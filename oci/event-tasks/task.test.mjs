import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {step} from './queue.mjs'
import {proposalRef,inspect,flows,pack,pathsFor} from './fork.mjs'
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
  return {taskId:'one',agent:'third',requestId:'req_x',state:'done',data:{requestId:'req_x',result:'done'}}
 }
 const next=()=>step('k',{title:'test',body:'fixture'},call,root)
 await assert.rejects(next,/lost/)
 assert.equal(await next(),null)
 assert.equal((await next()).agent,'third')
 assert.equal((await next()).state,'done')
 assert.equal(sent.length,2)
})
test('レビューは担当名でなく元の案件を指定',async t=>{
 await step('r',{title:'check',body:'fixture',reviewOf:'one',capability:'oci-git'},async(n,a)=>{
   assert.equal(a.reviewOf,'one')
   assert.equal(a.capability,'oci-git')
   assert(!('to' in a))
   return {taskId:'two',state:'waiting'}
 },temp(t))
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

import {approved} from './queue.mjs'
test('説明が付いても対象が一意の判定だけを採用',()=>{
 const sha='1'.repeat(40)
 const line='VERDICT APPROVE '+sha
 assert(approved('調査済み\n'+line+'\n検証内容',sha))
 for(const bad of ['APPROVE',line+'0',line+'\nVERDICT REJECT',line+'\n'+line,'引用 '+line]) assert(!approved(bad,sha))
 assert(!approved(line,'2'.repeat(40)))
})

test('作業ブランチなしで依頼ごとの解決案を参照し、別依頼の枝を拒否する',()=>{
 const requestId='req_'+'a'.repeat(48)
 const task={agent:'worker',requestId,data:{}}
 assert.equal(proposalRef(task),'refs/event-tasks/proposals/'+requestId)
 assert.equal(proposalRef({...task,requestId:'../main'}),null)
 task.data.branch='worker/aaaaaaaa'
 assert.equal(proposalRef(task),'refs/heads/worker/aaaaaaaa')
 task.data.branch='worker/bbbbbbbb'
 assert.equal(proposalRef(task),null)
})
