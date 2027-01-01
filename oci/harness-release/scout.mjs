// 受付の弱い所を、モデルを使わずに探し続ける常駐 (config.oci.toml の harness-scout)。見つけたものは自律グラフに気づきとして置く。
//   壊してみる: 受付のコードを 1 か所だけ壊し、試験が 1 つも落ちなければ「壊れても気づかない所」。
//   乱数で動かす: どんな順でも守ることの試験を、毎回違う乱数で回し、落ちたら本物の不具合。
// 同じ壊し方は 2 度試さない。コードが変わった行だけ、また試す。CPU は systemd の側で抑える。
import {createHash,randomInt} from 'node:crypto'
import {execFile} from 'node:child_process'
import {existsSync,mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {HUB,runTest,withTree} from './gate.mjs'

const exec=promisify(execFile)
const STATE=homedir()+'/.local/state/harness-release', FILE=STATE+'/scout.json'
export const TARGETS=['hub/board.ts','hub/progress.ts']
const GROUP=5, MAX_OPEN=3
const OPS=[['===','!=='],['!==','==='],[' && ',' || '],[' || ',' && '],[' >= ',' > '],[' <= ',' < '],[' > ',' >= '],[' < ',' <= '],['true','false'],['false','true'],[' ?? ',' && '],[' + 1',' + 2'],['.slice(-','.slice('],['?.ok','']]
const hash=s=>createHash('sha1').update(s).digest('hex').slice(0,10)

/** 1 か所だけ壊す方法を全部。id は行の中身で決まるので、前後の行が増えても変わらない。 */
export function mutants(file,source) {
  const out=[], seen=new Map()
  source.split('\n').forEach((text,line)=>{
    const code=text.trim()
    if(!code || /^(\/\/|\*|\/\*|import |export (interface|type) |interface |type )/.test(code)) return
    const n=seen.get(code)??0
    seen.set(code,n+1)
    const add=(next,what)=>out.push({id:hash([file,code,n,what].join('\0')),file,line,was:code.slice(0,300),now:next.trim().slice(0,300),next})
    for(const [from,to] of OPS) for(let i=text.indexOf(from),k=0;i>=0;i=text.indexOf(from,i+from.length),k++) {
      if(/^\w/.test(from) && /\w/.test((text[i-1]??' ')+(text[i+from.length]??' ')) && (/\w/.test(text[i-1]??' ') || /\w/.test(text[i+from.length]??' '))) continue
      add(text.slice(0,i)+to+text.slice(i+from.length),from+k)
    }
    if(/^(this\.|progress = |attempts|row = |to = |tried\[).*;$/.test(code)) add('','drop')
  })
  return out
}
export const apply=(source,m)=>source.split('\n').map((t,i)=>i===m.line?m.next:t).join('\n')
/** 今のコードで、その壊し方をもう一度作る (行が動いていても見つける)。 */
export const again=(source,m)=>mutants(m.file,source).find(x=>x.id===m.id)

/** 試験が 1 つでも落ちれば気づけている。早く落ちるものから回す。 */
export async function noticed(tree,files=['cases.test.ts','board.test.ts','invariants.test.ts']) {
  for(const f of files) if(!(await runTest(tree,f,{seed:f==='invariants.test.ts'?randomInt(1,1e9):0,timeout:60_000})).ok) return true
  return false
}

export function signal(group) {
  return {key:'mutants-'+hash(group.map(m=>m.id).join()),kind:'signal',weight:3,for:['harness'],title:`受付の試験が気づかない壊れ方 ${group.length} 件`,
    body:('次のどれか 1 か所だけを変えても、受付の試験は 1 つも落ちなかった。動きの変わる壊れ方なら、それで落ちる場面を test/cases.json に足すと守りが強くなる (場面だけの仕事でよい)。'+
      '元から使われていない行なら、消すか、気づきを dropped にする。\n\n'+group.map(m=>`- ${m.file} (${m.id})\n  前: ${m.was}\n  後: ${m.now||'(行を消す)'}`).join('\n')).slice(0,2400)}
}
export const fuzzSignal=(seed,why)=>({key:'fuzz-'+hash(why.replace(/\d+/g,'')),kind:'signal',weight:9,for:['harness'],title:'どんな順でも守るはずの決まりが破れた',
  body:`SEED=${seed} node --test test/invariants.test.ts で落ちる。今の main の不具合。\n\n${why.slice(0,1800)}`})

const load=()=>existsSync(FILE)?JSON.parse(readFileSync(FILE,'utf8')):{tried:[],found:[],queue:[]}
const save=s=>{mkdirSync(STATE,{recursive:true,mode:0o700});writeFileSync(FILE+'.tmp',JSON.stringify(s),{mode:0o600});renameSync(FILE+'.tmp',FILE)}
/** これまでに見つかった、気づけない壊れ方 (gate が場面だけの案を確かめるのに使う)。 */
export const survivors=()=>load().found

async function main() {
  const {portal}=await import('../glm-hub/portal.ts'), sleep=ms=>new Promise(r=>setTimeout(r,ms))
  const call=async(name,args)=>{const r=await portal('tools/call',{name:'event-hub_'+name,arguments:args}), t=r.content?.[0]?.text??'';if(r.isError) throw Error(t.slice(0,500));return JSON.parse(t)}
  const repo=STATE+'/scout-repo', base=STATE+'/scout-tree', git=(...a)=>exec('git',['-C',repo,...a],{maxBuffer:32<<20,timeout:180_000}).then(r=>r.stdout.trim())
  let head='', fetched=0, fuzzed=0
  for(;;) {
    if(Date.now()-fetched>30*60_000) {
      if(!existsSync(repo)) await exec('git',['clone','--quiet','--depth','1','https://github.com/gw31415/dotfiles.git',repo])
      await git('fetch','--quiet','--depth','1','origin','main')
      fetched=Date.now()
      const now=await git('rev-parse','origin/main:'+HUB.slice(0,-1))
      if(now!==head) {
        await git('checkout','--quiet','--force','--detach','origin/main')
        head=now
        if(await withTree(repo+'/'+HUB,tree=>noticed(tree))) {console.error('今の main の試験が落ちるので、次に変わるまで待つ');head='';await sleep(30*60_000);continue}
      }
    }
    const s=load(), all=TARGETS.flatMap(f=>mutants(f,readFileSync(repo+'/'+HUB+f,'utf8'))), live=new Set(all.map(m=>m.id)), tried=new Set(s.tried)
    // 直って気づけるようになったもの、行ごと無くなったものは忘れる。
    s.tried=s.tried.filter(id=>live.has(id));s.found=s.found.filter(m=>live.has(m.id));s.queue=s.queue.filter(m=>live.has(m.id))
    const left=all.filter(m=>!tried.has(m.id))
    if(Date.now()-fuzzed>(left.length?20:5)*60_000) {
      fuzzed=Date.now()
      const seed=randomInt(1,1e9), r=await withTree(repo+'/'+HUB,tree=>runTest(tree,'invariants.test.ts',{seed}))
      if(!r.ok) {const why=r.stdout.match(/error: [\s\S]{0,1500}/)?.[0]??'時間切れか、途中で止まった';await call('graph_edit',{add:[fuzzSignal(seed,why)]});console.log('見つけた: 乱数の試験',seed)}
    } else if(left.length) {
      const m=left[randomInt(left.length)]
      const ok=await withTree(repo+'/'+HUB,async tree=>{const f=path.join(tree,m.file);writeFileSync(f,apply(readFileSync(f,'utf8'),m));return noticed(tree)})
      s.tried.push(m.id)
      if(!ok) {const {next,line,...keep}=m;s.found.push(keep);s.queue.push(keep);console.log('見つけた: 気づけない壊れ方',m.id)}
    } else await sleep(60_000)
    if(s.queue.length>=GROUP || (!left.length && s.queue.length)) {
      // まだ手を打っていない気づきが溜まっている間は、足さずに持っておく。
      const open=[]
      for(const key of s.posted??[]) if((await call('graph_read',{key}).catch(()=>null))?.state==='open') open.push(key)
      s.posted=open
      if(open.length<MAX_OPEN) {const g=signal(s.queue.slice(0,GROUP));await call('graph_edit',{add:[g]});s.posted.push(g.key);s.queue=s.queue.slice(GROUP)}
      else if(!left.length) await sleep(10*60_000)
    }
    save(s)
  }
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
  if(process.argv[2]==='status') {const s=load();console.log(JSON.stringify({tried:s.tried.length,found:s.found.length,waiting:s.queue.length}))}
  else await main()
}
