import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {once,step} from './queue.mjs'
import {proposalOf,inspect,flows,pack,pathsFor} from './fork.mjs'
function temp(t) {
 const d=mkdtempSync(tmpdir()+'/tasks-')
 t.after(()=>rmSync(d,{recursive:true,force:true}))
 return d
}
test('担当未指定、応答喪失から同じキーで復元、第三の担当、結果の再読込',async t=>{
 const root=temp(t),sent=[]
 const call=async(n,a)=>{
  assert(!('to' in a || 'agents' in a))
  if(n==='tasks_submit') {
   sent.push(a.key)
   if(sent.length===1) throw Error('lost')
   assert.equal(a.key,sent[0])
   return {taskId:'one',state:'waiting'}
  }
  assert.equal(n,'tasks_status')
  return {taskId:'one',agent:'third',state:'done',remaining:[]}
 }
 const next=()=>step('k',{title:'test',body:'fixture'},call,root)
 await assert.rejects(next,/lost/)
 assert.equal(await next(),null)
 assert.equal((await next()).agent,'third')
 assert.equal((await next()).state,'done')
 assert.equal(sent.length,2)
})
test('条件の残る done は受け取らず、質問と確認待ちは終わりとして返す',async t=>{
 const at=(state,more={})=>step(state,{title:'t',body:'b'},async()=>({taskId:'x',state,...more}),temp(t))
 await assert.rejects(at('done',{remaining:['a']}))
 for(const state of ['failed','review','asking']) assert.equal((await at(state)).state,state)
})
test('送信は一度だけ。結果が分からなければ外の状態を見てから決める',async()=>{
 const ops={},acts=[]
 const call=async(_,{key,state,ref})=>{
  const o=ops[key]
  if(state==='begin') {if(o&&o.state!=='absent') return {proceed:false,...o};ops[key]={state:'unknown',at:0};return {proceed:true}}
  ops[key]={...o,state,ref};return {proceed:false}
 }
 const go=(now,seen,fail)=>once({taskId:'t',key:'k',find:()=>seen,act:()=>{acts.push(now);if(fail) throw Error('切れた')}},call,now)
 await assert.rejects(go(1,null,true))
 assert.equal(await go(1000),null) // 直後はまだ決めない
 assert.equal(await go(1000,'run-1'),false)
 assert.equal(ops.k.ref,'run-1')
 assert.equal(await go(9e6),false)
 ops.k={state:'unknown',at:0}
 assert.equal(await go(9e6),true) // 無かったと確かめたので、もう一度送る
 assert.deepEqual(acts,[1,9e6])
})
for(const [i,path] of ['internal/gui/gui.go','macSKK/State.swift'].entries())test('実際の三者競合 '+path,t=>{
 const cwd=temp(t)
 const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim()
 git('init','-qb','main')
 git('config','user.name','test');git('config','user.email','test@example.com')
 execFileSync('mkdir',['-p',path.slice(0,path.lastIndexOf('/'))],{cwd})
 function commit(text) {
   writeFileSync(cwd+'/'+path,text+'\n')
   git('add','.')
   git('commit','-qm',text)
   return git('rev-parse','HEAD')
 }
 const original=commit('base'),old=commit('fork')
 git('checkout','-qb','next',original)
 const base=commit('upstream')
 const plan=inspect(flows[i],cwd,old,base)
 assert.deepEqual(plan.paths,[path])
 assert.match(git('show',plan.ref+':'+path),/<<<<<<</)
 git('checkout','-q','main')
 const proposed=commit('both')
 assert.equal(pack(git,old,base,proposed,[path])[path],git('rev-parse',proposed+':'+path))
 assert.throws(()=>inspect(flows[i],cwd,proposed,base))
 assert.throws(()=>pathsFor(flows[i],['100644 '+old+' 1\t.github/workflows/release.yml']))
})

test('確認まで済んだ依頼の、対象リポジトリのコミットだけを成果物にする',()=>{
 const commit='1'.repeat(40),artifacts=[{repo:'o/other',commit:'2'.repeat(40)},{repo:'o/a',commit}]
 assert.equal(proposalOf({state:'done',artifacts},'o/a'),commit)
 assert.equal(proposalOf({state:'failed',artifacts},'o/a'),null)
 assert.equal(proposalOf({state:'done'},'o/a'),null)
})
