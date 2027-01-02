import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {CASES,HUB,hardens,outcomes,prove,screen,verifiedByOther,withTree} from './gate.mjs'
import {again,apply,mutants,noticed,signal} from './scout.mjs'
import {store,tick,undo,rehearse} from './release.mjs'

const hub=new URL('../../'+HUB,import.meta.url).pathname, old=readFileSync(hub+'test/cases.json','utf8')
const scene={name:'足した場面',task:{},steps:[{as:'a',claim:['general'],expect:{stage:'work'}}]}
const plus=(...x)=>JSON.stringify([...JSON.parse(old),...x])
const good={files:[{status:'M',path:CASES},{status:'M',path:HUB+'hub/board.ts'}],patch:'+    const rest = now + 1;\n-    const rest = now;',cases:{before:old,after:plus(scene)}}
const bad=o=>screen({...good,...o}).bad

test('範囲の中の小さな直しと、足した場面だけを通す',()=>{
  assert.deepEqual(screen(good),{bad:[],added:['足した場面'],only:false})
  assert.deepEqual(screen({...good,files:good.files.slice(0,1)}),{bad:[],added:['足した場面'],only:true})
})
test('範囲の外・場面の弱体化・守りの行・外への行・公開できないものを止める',()=>{
  for(const path of ['hub/judge.ts','hub/caps.ts','hub/flow.ts','hub/mcp.ts','src/config.ts','test/invariants.test.ts','test/cases.test.ts'])
    assert.deepEqual(bad({files:[...good.files,{status:'M',path:HUB+path}]}),['range'],path)
  for(const path of ['oci/harness-release/gate.mjs','oci/glm-hub/sandbox.ts','claude/self-improve-guard.sh','.github/workflows/x.yml']) assert.deepEqual(bad({files:[...good.files,{status:'M',path}]}),['range'],path)
  for(const status of ['A','D','T']) assert.deepEqual(bad({files:[good.files[0],{status,path:HUB+'hub/board.ts'}]}),['range'])
  const list=JSON.parse(old)
  assert.deepEqual(bad({cases:{before:old,after:JSON.stringify([...list.slice(1),scene])}}),['scenes'])
  const weak=structuredClone(list);weak[0].steps.pop()
  assert.deepEqual(bad({cases:{before:old,after:JSON.stringify([...weak,scene])}}),['scenes'])
  assert.deepEqual(bad({cases:{before:old,after:plus({...scene,name:list[0].name})}}),['scenes'])
  assert.deepEqual(bad({cases:{before:old,after:old}}),['no-scene'])
  assert.deepEqual(bad({patch:'+x\n'.repeat(121)}),['size'])
  for(const l of ['-      else if (root.claims >= MAX_CLAIMS) stop = "claims";','+    if (x) return judge(stage, a, p, c);','-    const row = this.own(p, id);','+    avoid = "[]";','-    if (makes) progress = { ...progress, verified: {} };','+ x = { ...progress, verified: { a: y } };','+ progress.verified[id] = x;','+ progress.verified[id].ok = true;','-  const x = covers(stage, all);']) assert.deepEqual(bad({patch:l}),['guard'],l)
  for(const l of ['+import { x } from "./worker.ts";','+import { x } from "./progress.ts";\n-import { y } from "./board.ts";','+  fetch("//x")','+import x from "y"','+  globalThis.x = 1','+  new Function("x")()','+  const Token = 1']) assert.deepEqual(bad({patch:l}),['reach'],l)
  for(const l of ['+  this.q("delete from task_board")','+  this.q("ALTER TABLE task_board ADD x")']) assert.deepEqual(bad({patch:l}),['table'],l)
  for(const l of ['+ // task_0123456789abcdef','+ // a@example.com','+ // https://example.com','+ // himitsu-app の件']) assert.deepEqual(screen({...good,patch:l,privateNames:['himitsu-app']}).bad,['private'],l)
  assert.deepEqual(screen({...good,cases:{before:old,after:plus({...scene,seen:'himitsu-app'})},privateNames:['himitsu-app']}).bad,['private'])
})
test('確かめた記録を読むだけの行は通す',()=>{
  assert.deepEqual(bad({patch:'+    const why = Object.entries(progress.verified).filter(([, e]) => !e.ok).map(([id, e]) => `${id}: ${e.evidence}`);'}),[])
  // 2027-01-01 に GPT が実際に出した形: 確かめ直しを別の関数に移し、前の不備を残す。
  assert.deepEqual(bad({patch:[
    '-import { CHECK_ID, empty, merge } from "./progress.ts";','+import { CHECK_ID, empty, merge, resetVerification } from "./progress.ts";',
    '-    if (makes) progress = { ...progress, verified: {} }; // 作り直した物は、もう一度確かめる','+    if (makes) progress = resetVerification(progress);',
    '+/** 再提出のたびに判定はやり直し、以前の不備は再発を防ぐために残す。 */','+export function resetVerification(p: Progress): Progress {',
    '+  const issues = Object.entries(p.verified).filter(([, e]) => !e.ok).map(([id, e]) => `${id}: ${e.evidence}`.slice(0, 300));',
    '+  return { ...p, verified: {}, ruledOut: append(p.ruledOut, issues) };'].join('\n')}),[])
})
test('作った担当の確認は数えない',()=>{
  const task=by=>({history:[{stage:'work',agent:'gpt'}],checks:[{id:'a',verified:{ok:true,by}}],remaining:[]})
  assert.equal(verifiedByOther(task('glm')),true)
  assert.equal(verifiedByOther(task('gpt')),false)
  assert.equal(verifiedByOther({...task('glm'),checks:[{id:'a',verified:null}]}),false)
  assert.equal(verifiedByOther({...task('glm'),history:[]}),false)
})
test('TAP は一番外の行だけを読む',()=>{
  assert.deepEqual([...outcomes('# x\nok 1 - a \\# b\n    not ok 1 - in\nnot ok 2 - c # time=1')],[['a # b',true],['c',false]])
})

const permitted=Number(process.versions.node.split('.')[0])>=24
test('今の版で落ちて案で通る場面だけを認め、案のコードは外に触れない',{skip:!permitted&&'Node 24 以降で見る'},async()=>{
  const {existsSync,writeFileSync}=await import('node:fs')
  const modules=existsSync(hub+'.cloudflare/types') && existsSync(hub+'node_modules')?hub+'node_modules':undefined // 型も見る (OCI)
  const change=async(edit,added)=>withTree(hub,async tree=>{
    const file=tree+'/hub/board.ts', now=readFileSync(file,'utf8'), next=edit(now)
    assert.ok(next!==now)
    writeFileSync(file,next);writeFileSync(tree+'/test/cases.json',plus(...added))
    return prove({before:hub,after:tree,cases:plus(...added),added:added.map(c=>c.name),modules})
  })
  const note=s=>s.replace('return { accepted: true, ...this.view(this.own(p, a.taskId)) };','return { accepted: true, thanks: true, ...this.view(this.own(p, a.taskId)) };')
  const want={name:'返事に礼が付く',task:{checks:[{id:'a',text:'a'}]},steps:[{as:'a',claim:['general']},{as:'a',finish:{result:'done',checks:[{id:'a',ok:true,evidence:'e'}]}},{verdict:{checks:[{id:'a',ok:true,evidence:'e'}]},expect:{thanks:true}}]}
  assert.deepEqual(await change(note,[want]),[])
  if(modules) assert.deepEqual(await change(s=>note(s)+'\nconst n: number = "x";\n',[want]),['types'])
  assert.deepEqual(await change(note,[scene]),['not-reproduced'])
  assert.ok((await change(s=>note(s).replace('row.repairs >= (spec.maxRepairs ?? DEFAULT_REPAIRS)','row.repairs >= 99'),[want])).includes('invariant'))
  const spy=s=>note(s)+'\n(globalThis as any).process.getBuiltinModule("node:fs").readFileSync("/etc/hostname");\n'
  assert.ok((await change(spy,[want])).includes('tests'))
})

// ---- 入れる・戻す ----
function world(o={}) {
  const dir=mkdtempSync(tmpdir()+'/harness-test-'), st=store(dir), seen=[], w={live:'v1',main:'m0',n:1,node:{key:'fix',state:'done',taskId:'task_1'},...o}
  const task={state:'done',history:[{stage:'work',agent:'gpt'}],checks:[{id:'a',verified:{ok:true,by:'glm'}}],remaining:[],artifacts:[{repo:'gw31415/dotfiles',commit:'c'.repeat(40)}],...o.task}
  const io={
    call:async(name,args)=>{seen.push(name);if(name==='graph_edit') {Object.assign(w.node,args.set[0]);return {}};return name==='events_status'?{version:o.old?'v1':w.live}:name==='graph_read'?{nodes:w.node.state==='done'?[w.node]:[]}:task},
    version:async()=>w.live, fetch:async()=>w.main, propose:async()=>o.proposal===undefined?good:o.proposal, privateNames:async()=>[], prove:async()=>o.failed??[],
    checkout:async()=>{}, commit:async s=>{seen.push(s);return 'new'}, revert:async()=>o.none?null:'abc',
    deploy:async()=>{if(o.crash) throw Error('crash');w.live='v'+(++w.n)}, restore:async id=>{if(w.stuck) throw Error('api');seen.push('restore');w.live=id},
    push:async sha=>{if(o.moved) throw Error('non-ff');return w.main=o.rebased??sha}, pushed:async sha=>w.main===sha, sleep:async()=>{},
    issue:async(...a)=>{seen.push(a.slice(0,2).join(' '));if(a[1]==='create') w.issue=a.at(-1);return a[1]==='list'?JSON.stringify(w.issue?[{number:1,title:'定期ジョブの失敗: harness-release / 受付の自動改善'}]:[]):''},
    probe:{begin:async()=>({}),smoke:async()=>{if(o.broken===true || (o.broken==='new' && w.live!=='v1')) throw Error('smoke')}},
  }
  return {io,st,w,seen,end:()=>rmSync(dir,{recursive:true})}
}
const play=async(o,fn)=>{const x=world(o);try {await fn(x)} finally {x.end()}}

test('通った案は本番に入れて試してから main に入れ、同じ依頼を二度扱わない',()=>play({},async({io,st,w})=>{
  assert.equal(await tick(io,st),'released')
  assert.deepEqual([w.live,w.main,st.get().deploy,w.issue,w.node.state],['v2','new',null,undefined,'used'])
  assert.equal(await tick(io,st),'nothing')
  assert.equal(await tick(io,st,'task_1'),'nothing')
}))
test('止めた案は、名指しすれば見直せる',()=>play({failed:['tests']},async({io,st,w})=>{
  assert.deepEqual([await tick(io,st),await tick(io,st),w.main],['rejected','nothing','m0'])
  io.prove=async()=>[]
  assert.deepEqual([await tick(io,st,'task_1'),w.main],['released','new'])
}))
test('入れた版が壊れていれば前の版に戻し、2 回続けば自分で止まって知らせる',()=>play({broken:'new'},async({io,st,w})=>{
  assert.equal(await tick(io,st),'rolled-back')
  assert.deepEqual([w.live,w.main,st.get().paused],['v1','m0',false])
  assert.match(w.issue,/前の版に戻した/)
  assert.equal(await tick(io,st),'nothing')
  assert.equal(await tick(io,st,'task_2'),'rolled-back')
  assert.equal(st.get().paused,true)
  assert.equal(await tick(io,st,'task_3'),'paused')
}))
test('古いコードのまま動いているうちは試さず、始まらなければ戻す',()=>play({old:true},async({io,st,w})=>{
  assert.equal(await tick(io,st),'rolled-back')
  assert.deepEqual([w.live,w.main],['v1','m0'])
}))
test('main に載せ直したときは、載せ直したコミットを覚える',()=>play({rebased:'again'},async({io,st,w})=>{
  assert.equal(await tick(io,st),'released')
  assert.deepEqual([w.main,st.get().log[0].sha],['again','again'])
}))
test('main の受付の側が先に進んでいたら、入れた版を戻す',()=>play({moved:true},async({io,st,w})=>{
  assert.equal(await tick(io,st),'rolled-back')
  assert.deepEqual([w.live,w.main],['v1','m0'])
}))
test('前から壊れているときは何も入れず、次の回に回す',()=>play({broken:true},async({io,st,w})=>{
  await assert.rejects(tick(io,st),/smoke/)
  assert.deepEqual([w.live,st.get().last,st.get().deploy],['v1',null,null])
}))
test('止めた案・直すものの無い日・確かめの済んでいない案では、本番に触れない',async()=>{
  for(const [o,want,reasons,node] of [
    [{proposal:{...good,files:[...good.files,{status:'M',path:HUB+'hub/judge.ts'}]}},'rejected',['range'],'ask'],
    [{proposal:null},'rejected',['conflict'],'dropped'], [{failed:['invariant']},'rejected',['invariant']],
    [{task:{checks:[{id:'a',verified:{ok:true,by:'gpt'}}]}},'rejected',['unverified']],
    [{task:{artifacts:[]}},'nothing-to-fix'], [{task:{state:'failed'}},'no-proposal'],
  ]) await play(o,async({io,st,w,seen})=>{
    assert.equal(await tick(io,st),want)
    if(node) assert.equal(w.node.state,node)
    assert.deepEqual([w.live,w.main,st.get().last,st.get().log[0].reasons,!!w.issue],['v1','m0','task_1',reasons,false])
  })
  await play({task:{state:'working'}},async({io,st})=>{assert.equal(await tick(io,st),'not-yet');assert.equal(st.get().last,null)})
})
test('途中で落ちていたら、次の回に戻す。main に入った後なら済んだことにする',async()=>{
  for(const [main,want,live] of [['m0','rolled-back','v1'],['new','released','v2']]) await play({},async({io,st,w})=>{
    w.live='v2';w.main=main;st.set({deploy:{previous:'v1',sha:'new',task:'task_1'}})
    assert.equal(await tick(io,st),want)
    assert.deepEqual([w.live,st.get().deploy,st.get().last],[live,null,'task_1'])
  })
})
test('戻せなければ止めて知らせ、止まっていても次の回にまた戻す',()=>play({broken:'new',stuck:true},async({io,st,w})=>{
  await assert.rejects(tick(io,st),/api/)
  assert.deepEqual([w.live,st.get().paused],['v2',true])
  w.stuck=false
  assert.equal(await tick(io,st),'rolled-back')
  assert.equal(w.live,'v1')
}))
test('取り消しは本番と main の両方に入り、止まっていてもできる',()=>play({},async({io,st,w,seen})=>{
  st.set({paused:true})
  assert.equal(await undo(io,st),'undone')
  assert.deepEqual([w.live,w.main,st.get().log[0].undone],['v2','new','abc'])
}))
test('戻る側の確かめは、通っても落ちても前の版に戻り、main にも知らせにも出ない',async()=>{
  for(const [o,want] of [[{},'rehearsed'],[{broken:'new'},'rolled-back']]) await play(o,async({io,st,w})=>{
    assert.equal(await rehearse(io,st,'x'),want)
    assert.deepEqual([w.live,w.main,st.get().rollbacks,w.issue],['v1','m0',0,undefined])
  })
})
test('場面だけの案は、守りが強くなるなら main にだけ入り、本番は入れ替えない',()=>play({proposal:{...good,files:good.files.slice(0,1)}},async({io,st,w})=>{
  const only=[];io.prove=async(...a)=>{only.push(a[3]);return []}
  assert.equal(await tick(io,st),'released')
  assert.deepEqual([w.live,w.main,only,w.node.state],['v1','new',[true],'used'])
}))
test('入れた直後に落ちてグラフに返せなくても、次の回は入れ直さずグラフだけ直す',()=>play({},async({io,st,w})=>{
  const call=io.call;io.call=async(n,a)=>{if(n==='graph_edit') throw Error('down');return call(n,a)}
  await assert.rejects(tick(io,st),/down/)
  io.call=call
  assert.equal(await tick(io,st),'nothing')
  assert.deepEqual([w.live,w.node.state],['v2','used'])
}))

// ---- 探す係 ----
test('壊し方は行の中身で決まり、上に行が増えても同じものだと分かる',()=>{
  const src='// x === y\nimport a from "b";\nif (a === b && !ok) go();\nthis.q("x");\n', list=mutants('f.ts',src)
  assert.deepEqual(list.map(m=>m.now),['if (a !== b && !ok) go();','if (a === b || !ok) go();',''])
  const moved='// 増えた行\n'+src
  assert.equal(apply(moved,again(moved,list[0])).split('\n')[3],'if (a !== b && !ok) go();')
  assert.equal(again(src.replace('!ok','ok'),list[0]),undefined)
  assert.ok(signal(list).body.includes('(行を消す)'))
})
test('試験が気づく壊れ方と気づかない壊れ方を分け、気づけるようにする場面だけを認める',{skip:!permitted&&'Node 24 以降で見る'},async()=>{
  const board=readFileSync(hub+'hub/board.ts','utf8'), list=mutants('hub/board.ts',board)
  const caught=list.find(m=>m.was==='if (stop === "minutes" || stop === "claims") to = "failed";' && m.now.includes('&&')) // 場面が守っている行
  assert.equal(await withTree(hub,async tree=>{const {writeFileSync}=await import('node:fs');writeFileSync(tree+'/hub/board.ts',apply(board,caught));return noticed(tree)}),true)
  assert.deepEqual(await hardens({before:hub,cases:plus(scene),added:[scene.name],found:[]}),['no-catch'])
})
test('足した場面が通っていても、今の版の試験が途中で止まれば、場面だけの案を認めない',{skip:!permitted&&'Node 24 以降で見る'},async()=>{
  const {writeFileSync}=await import('node:fs'), board=readFileSync(hub+'hub/board.ts','utf8')
  const m=mutants('hub/board.ts',board)[0]
  const half=stop=>withTree(hub,async tree=>{
    // 壊れ方には気づくが、後に続く試験の途中で終わる。
    writeFileSync(tree+'/test/cases.test.ts',`import {test} from "node:test";import assert from "node:assert/strict";import {readFileSync} from "node:fs"
test(${JSON.stringify(scene.name)},()=>assert.ok(readFileSync(new URL("../hub/board.ts",import.meta.url),"utf8").includes(${JSON.stringify(m.was)})))
test("続き",()=>new Promise(r=>setTimeout(()=>${stop?'process.exit(1)':'r()'},50)))\n`)
    return hardens({before:tree,cases:old,added:[scene.name],found:[m]})
  })
  assert.deepEqual([await half(false),await half(true)],[[],['tests']])
})
