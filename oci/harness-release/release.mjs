// 自律グラフが出す受付の直し (グラフの area: harness) を、機械で確かめて本番と main に入れる。だめなら前の版に戻す。README.md を見る。
//   tick            systemd のタイマーから。新しい案が 1 件あれば扱う
//   status・pause・resume・undo   mise run harness:<名前> から
//   review          GPT の受け手の道具 harness_review から。うまくいかなかった依頼と、前の案の結果を返す
//   try <taskId>    その依頼の案を、タイマーを待たずに扱う
//   check <sha>     その案が通るか止まるかだけを見る。何も変えず、知らせもしない
//   rehearse <sha>  判定を飛ばして入れ、試し、必ず前の版に戻す (戻る側の確かめ。main には入れない)
// 戻す手順は受付を通らず、Cloudflare に前の版を指すだけにする (受付が壊れていても戻せる)。
import {execFile} from 'node:child_process'
import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {portal} from '../glm-hub/portal.ts'
import {CASES,HUB,REASON,hardens,prove,screen,verifiedByOther} from './gate.mjs'
import {survivors} from './scout.mjs'
import * as probe from './smoke.mjs'

const exec=promisify(execFile)
const REPO='gw31415/dotfiles', WORKER='event-hub'
const ACCOUNT='13a55b9dcc294b710f7ce0e6085364a1'
const TITLE='定期ジョブの失敗: harness-release / 受付の自動改善'
const PREFIX='harness-improve: '
const MAX_ROLLBACKS=2
// 受け手とつながっている Durable Object は、これが無いと古いコードのまま動き続ける。
const NOW=['--durable-objects-code-update-mode','immediate']
const ROOT=fileURLToPath(new URL('../..',import.meta.url))
const STATE=homedir()+'/.local/state/harness-release', MODULES=ROOT+HUB+'node_modules'
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const sh=async(cmd,args,o={})=>(await exec(cmd,args,{maxBuffer:32<<20,timeout:180_000,...o})).stdout.trim()

export function store(dir=STATE) {
  const file=dir+'/state.json'
  const read=()=>existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{last:null,deploy:null,rollbacks:0,paused:false,log:[]}
  const write=value=>{mkdirSync(dir,{recursive:true,mode:0o700});writeFileSync(file+'.tmp',JSON.stringify(value,null,2),{mode:0o600});renameSync(file+'.tmp',file)}
  return {get:read,set:add=>write({...read(),...add}),log:entry=>{const s=read();write({...s,log:[{at:new Date().toISOString(),...entry},...s.log].slice(0,20)})}}
}

/** 外とのやりとり。試験ではここを差し替える。 */
export function real() {
  const repo=STATE+'/repo', tree=STATE+'/tree'
  const git=(...a)=>sh('git',['-C',repo,...a]), at=(...a)=>sh('git',['-C',tree,...a])
  const cf=(...a)=>sh('npx',['cf',...a],{cwd:ROOT+HUB,env:{...process.env,CLOUDFLARE_ACCOUNT_ID:ACCOUNT}})
  const call=async(name,args)=>{
    const r=await portal('tools/call',{name:'event-hub_'+name,arguments:args}), text=r.content?.[0]?.text??''
    if(r.isError) throw Error(text.slice(0,500)||name)
    return JSON.parse(text)
  }
  const version=async()=>{
    const out=JSON.parse(await cf('workers','deployments','list','--worker',WORKER)), list=out.deployments??out.result?.deployments??out
    const live=list[0]?.versions
    if(live?.length!==1 || live[0].percentage!==100) throw Error('今の版が 1 つに決まらない')
    return live[0].version_id
  }
  const checkout=async ref=>{
    await git('worktree','prune')
    if(existsSync(tree)) await git('worktree','remove','--force',tree)
    await git('worktree','add','--quiet','--detach',tree,ref)
  }
  return {
    call,version,tree:tree+'/'+HUB,
    async fetch(task) {
      if(!existsSync(repo)) await sh('git',['clone','--quiet','https://github.com/'+REPO+'.git',repo])
      await git('fetch','--quiet','origin','main')
      if(task) await git('fetch','--quiet',homedir()+'/ghq/github.com/'+REPO,task)
      return git('rev-parse','origin/main')
    },
    /** 案の差を、古い基点のままでなく今の main に当てる。当たらなければ null。 */
    async propose(commit,main) {
      const base=await git('merge-base',commit,main)
      const files=(await git('diff','--no-renames','--name-status',base,commit)).split('\n').filter(Boolean)
        .map(l=>({status:l.split('\t')[0],path:l.split('\t').slice(1).join('\t')}))
      const patch=(await exec('git',['-C',repo,'diff','--no-renames','--no-ext-diff','--binary',base,commit],{maxBuffer:32<<20})).stdout
      if(!files.length) return {files,patch:'',cases:{before:'[]',after:'[]'}}
      await checkout(main)
      const file=STATE+'/proposal.patch'
      writeFileSync(file,patch)
      if(!await at('apply','--3way','--index',file).then(()=>true,()=>false)) return null
      const show=ref=>exec('git',['-C',tree,'show',ref+':'+CASES],{maxBuffer:32<<20}).then(r=>r.stdout)
      return {files,patch:await at('diff','--cached','--no-renames','--no-ext-diff','-U0'),cases:{before:await show('HEAD'),after:await show('')}}
    },
    privateNames:async()=>(await sh('gh',['api','--paginate','user/repos?visibility=private&per_page=100','--jq','.[].name'])).split('\n').filter(n=>n.length>3),
    /** only は場面だけの案。入れ替えるコードが無いので、守りが強くなるかだけを見る。 */
    async prove(main,cases,added,only) {
      const before=STATE+'/main'
      if(existsSync(before)) await git('worktree','remove','--force',before)
      await git('worktree','add','--quiet','--detach',before,main)
      try {return only?await hardens({before:before+'/'+HUB,cases,added,found:survivors()}):await prove({before:before+'/'+HUB,after:tree+'/'+HUB,cases,added,modules:MODULES})}
      finally {await git('worktree','remove','--force',before)}
    },
    checkout,
    async commit(subject,lines) {
      await at('-c','user.name=gw31415','-c','user.email=24710985+gw31415@users.noreply.github.com','commit','--quiet','-m',subject,'-m',lines.join('\n'))
      return at('rev-parse','HEAD')
    },
    async revert() {
      const sha=(await git('log','origin/main','--format=%H%x09%s','-n','200')).split('\n').map(l=>l.split('\t')).find(([,s])=>s.startsWith(PREFIX))?.[0]
      if(!sha) return null
      await checkout('origin/main')
      await at('revert','--no-commit',sha)
      return sha
    },
    async deploy() {
      const cwd=tree+'/'+HUB, env={...process.env,CLOUDFLARE_ACCOUNT_ID:ACCOUNT}
      if(!existsSync(cwd+'node_modules')) await sh('ln',['-s',MODULES,cwd+'node_modules'])
      await sh('npx',['cf','build'],{cwd,env})
      await sh('npx',['cf','deploy',...NOW],{cwd,env})
    },
    restore:id=>cf('workers','deployments','create','--worker',WORKER,'--strategy','percentage','--versions',JSON.stringify([{version_id:id,percentage:100}]),...NOW),
    /** main に入れ、入ったコミットを返す。確かめているあいだに main が進んでいても、受付に関わらない変更なら載せ直す。 */
    async push(sha,remember) {
      for(let left=3;;left--) {
        remember(sha) // 入れた直後に落ちても、済んだかどうかを見分けられる
        if(await git('push','--quiet','origin',sha+':refs/heads/main').then(()=>true,e=>{if(!left) throw e;return false})) return sha
        const base=await git('rev-parse',sha+'^')
        await git('fetch','--quiet','origin','main')
        if(await git('diff','--name-only',base,'origin/main','--',HUB,'oci/harness-release','oci/glm-hub')) throw Error('確かめているあいだに、受付の側が変わった')
        await checkout('origin/main')
        await at('-c','user.name=gw31415','-c','user.email=24710985+gw31415@users.noreply.github.com','cherry-pick',sha)
        sha=await at('rev-parse','HEAD')
      }
    },
    pushed:async sha=>{await git('fetch','--quiet','origin','main');return git('merge-base','--is-ancestor',sha,'origin/main').then(()=>true,()=>false)},
    issue:(...a)=>sh('gh',a),
    sleep,probe,
  }
}

/** 公開のイシューに、決まった文だけを書く。案やログの文は載せない。 */
async function notify(io,lines) {
  const list=JSON.parse(await io.issue('issue','list','-R',REPO,'--label','job-failure','--state','open','--limit','200','--json','number,title'))
  const open=list.find(i=>i.title===TITLE)
  if(!lines) {if(open) await io.issue('issue','close','-R',REPO,String(open.number),'--comment','次の自動改善が最後まで通った。');return}
  const body=lines.join('\n')+'\n\n詳しい記録は OCI の `mise run harness:status`。止めるのは `harness:pause`、続けるのは `harness:resume`、最後の自動改善を取り消すのは `harness:undo` (oci/harness-release/README.md)。'
  if(open) await io.issue('issue','comment','-R',REPO,String(open.number),'--body',body)
  // agent-checked は、job-failure の自動修理に渡さない印。止めた案を自動で通し直さない。
  else await io.issue('issue','create','-R',REPO,'--label','job-failure','--label','agent-checked','--title',TITLE,'--body',body)
}

/** 前の版を指し直し、戻ったことを確かめる。受付は使わない。 */
async function restore(io,id) {
  let last
  for(let i=0;i<4;i++) {
    try {
      if(await io.version()===id) return
      await io.restore(id)
    } catch(e) {last=e}
    await io.sleep(5000)
  }
  if(await io.version()!==id) throw last??Error('戻っていない')
}

async function rollback(io,st,entry,push=true) {
  const s=st.get()
  try {await restore(io,s.deploy.previous)}
  catch(e) {
    // deploy を残すので、次の tick がまた戻す。
    st.set({paused:true})
    await notify(io,['- 入れた版を前の版に戻せなかった。次の回 (30 分以内) にまた戻す。自動改善は止めた。'])
    throw e
  }
  if(!push) {st.set({deploy:null});st.log({...entry,result:'rolled-back'});return 'rolled-back'}
  const rollbacks=s.rollbacks+1, paused=s.paused || rollbacks>=MAX_ROLLBACKS
  st.set({deploy:null,rollbacks,paused,last:entry.task??s.last})
  st.log({...entry,result:'rolled-back'})
  await notify(io,['- '+REASON.smoke+'。main には入れていない。',...(paused?[`- 続けて ${rollbacks} 回戻したので、自動改善を止めた。`]:[])])
  return 'rolled-back'
}

/** 試しが古いコードに当たらないよう、受付自身がその版で動き始めるまで待つ。 */
async function running(io,version) {
  for(let i=0;i<24;i++) {
    if((await io.call('events_status',{}).catch(()=>null))?.version===version) return
    await io.sleep(5000)
  }
  throw Error('入れた版が動き始めない')
}

/** 今の tree を本番に入れて試す。通れば main に入れ、だめなら戻す。 */
async function release(io,st,{sha,entry,push=true}) {
  // 入れる前から壊れているなら、案のせいにしない。次の回に回す。
  await io.probe.smoke(io.call)
  const half=await io.probe.begin(io.call), previous=await io.version()
  st.set({deploy:{previous,sha,task:entry.task??null,since:new Date().toISOString()}})
  const after=Date.now()
  try {
    await io.deploy()
    const version=await io.version()
    if(version===previous) throw Error('新しい版になっていない')
    await running(io,version)
    await io.probe.smoke(io.call,{half,after})
    if(push) {
      sha=await io.push(sha,sha=>st.set({deploy:{...st.get().deploy,sha}}))
    }
  } catch(e) {
    console.error(e.message)
    return rollback(io,st,entry,push)
  }
  if(!push) {await restore(io,previous);st.set({deploy:null});return 'rehearsed'}
  st.set({deploy:null,rollbacks:0,last:entry.task??st.get().last})
  st.log({...entry,sha,result:'released'})
  await notify(io,null)
  return 'released'
}

/** 案を今の main に載せて調べる。bad が空なら、tree に載ったまま入れられる。 */
export async function inspect(io,commit) {
  const main=await io.fetch(commit), proposal=await io.propose(commit,main)
  if(!proposal) return {bad:['conflict'],added:[]}
  const {bad,added,only}=screen({...proposal,privateNames:await io.privateNames()})
  return {bad:bad.length?bad:await io.prove(main,proposal.cases.after,added,only),added,only}
}

async function handle(io,st,id) {
  const task=await io.call('tasks_status',{taskId:id})
  if(['waiting','working'].includes(task.state)) return 'not-yet'
  const artifact=task.artifacts?.find(a=>a.repo===REPO)
  const finish=(result,reasons=[])=>{st.set({last:id});st.log({task:id,result,...(reasons.length?{reasons}:{})});return result}
  if(task.state!=='done') {
    if(['asking','review'].includes(task.state)) await io.call('tasks_cancel',{taskId:id})
    return finish('no-proposal')
  }
  if(!artifact) return finish('nothing-to-fix')
  const reject=reasons=>finish('rejected',reasons)
  if(!verifiedByOther(task)) return reject(['unverified'])
  const {bad,added,only}=await inspect(io,artifact.commit)
  if(bad.length) return reject(bad)
  if(only) {
    const sha=await io.push(await io.commit(PREFIX+'受付の試験が気づかなかった壊れ方に、場面を足す',['足した場面:',...added.map(n=>'- '+n),'','自動で確かめて入れた (oci/harness-release)。動くコードは変わらない。']),()=>{})
    st.set({last:id})
    st.log({task:id,scenes:added,sha,result:'released'})
    return 'released'
  }
  const sha=await io.commit(PREFIX+'受付の失敗を 1 つ直し、再現する場面を足す',['足した場面:',...added.map(n=>'- '+n),'','自動で確かめて入れた (oci/harness-release)。取り消すときは OCI で mise run harness:undo。'])
  return release(io,st,{sha,entry:{task:id,scenes:added}})
}

/** 入れ替えの途中で止まっていたら、main に入っていれば済んだことにし、そうでなければ戻す。 */
async function recover(io,st) {
  const {deploy}=st.get()
  if(!deploy) return null
  await io.fetch()
  if(deploy.sha && await io.pushed(deploy.sha)) {
    st.set({deploy:null,rollbacks:0,last:deploy.task??st.get().last})
    st.log({task:deploy.task,sha:deploy.sha,result:'released'})
    return 'released'
  }
  return rollback(io,st,{task:deploy.task,note:'途中で止まっていた'})
}

export async function tick(io,st,id) {
  const done=await recover(io,st)
  if(done) return done
  if(st.get().paused) return 'paused'
  // 名指し (try) なら、前に止めた案も見直せる。入れ終わったものは二度入れない。
  const node=id?null:(await io.call('graph_read',{area:'harness',state:'done'})).nodes[0], task=id??node?.taskId
  if(!task) return 'nothing'
  const past=()=>st.get().log.find(e=>e.task===task)
  const result=past()?.result==='released'?'nothing':!id && past()?past().result:await handle(io,st,task)
  // 結果をグラフに返す。次に考えるとき、何が通り、何がなぜ止まったかを見る。
  if(node && result!=='not-yet') await io.call('graph_edit',{by:'program',set:[{key:node.key,...settled(past())}]})
  return result
}
const settled=({result,reasons=[]}={})=>result==='released'?{state:'used',note:'確かめて main に入った'}
  :result==='rejected' && reasons.includes('range')?{state:'ask',note:'自動で入れられる範囲の外を変えた案。入れるかは持ち主が決める'}
  :result==='rejected'?{state:'dropped',note:'入れなかった: '+reasons.map(r=>REASON[r]).join('、')}
  :result==='rolled-back'?{state:'dropped',note:REASON.smoke}:{state:'used',note:'変えるものは無かった'}

/** 最後の自動改善を取り消して入れ直す。 */
export async function undo(io,st) {
  await recover(io,st)
  const main=await io.fetch(), undone=await io.revert()
  if(!undone) return 'nothing'
  const sha=await io.commit('受付の自動改善を取り消す',['取り消したコミット: '+undone])
  const result=await release(io,st,{sha,entry:{undone,from:main}})
  return result==='released'?'undone':result
}
export async function rehearse(io,st,commit) {
  await io.fetch(commit)
  await io.checkout(commit)
  return release(io,st,{sha:null,entry:{note:'戻る側の確かめ'},push:false})
}

if(process.argv[1]===fileURLToPath(import.meta.url)) {
  const [,,command='status',arg]=process.argv, io=real(), st=store()
  const show=()=>{const {log,...s}=st.get();return JSON.stringify({...s,log:log.slice(0,8)},null,2)}
  const commands={
    tick:()=>tick(io,st), status:async()=>{const g=await io.call('graph_read',{}).catch(()=>null);return JSON.stringify({自律グラフ:g?.graph,進行中:g?.running.map(n=>n.title),Amaが決めるもの:g?.forOwner.map(n=>n.title),直しの記録:JSON.parse(show())},null,2)}, undo:()=>undo(io,st),
    // グラフごと止める。受付が答えなくても、本番に入れるほうは先に止まる。
    pause:async()=>{st.set({paused:true});await io.call('graph_edit',{paused:true});return show()}, resume:async()=>{st.set({paused:false,rollbacks:0});await io.call('graph_edit',{paused:false});return show()},
    try:()=>{if(!/^task_[0-9a-f]{32}$/.test(arg??'')) throw Error('taskId');return tick(io,st,arg)},
    check:async()=>{if(!/^[0-9a-f]{40}$/.test(arg??'')) throw Error('sha');const {bad,added}=await inspect(io,arg);return bad.length?bad.map(b=>'止める: '+REASON[b]).join('\n'):'通る: '+added.join('、')},
    rehearse:()=>{if(!/^[0-9a-f]{40}$/.test(arg??'')) throw Error('sha');return rehearse(io,st,arg)},
    review:async()=>JSON.stringify({paused:st.get().paused,troubles:await io.call('tasks_troubles',{}),
      past:st.get().log.map(({at,result,reasons,scenes,undone,sha})=>({at,result,reasons:reasons?.map(r=>REASON[r]),scenes,undone,sha}))}),
  }
  if(!Object.hasOwn(commands,command)) throw Error('unknown command')
  console.log(await commands[command]())
}
