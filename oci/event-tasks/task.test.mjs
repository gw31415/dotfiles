import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {step} from './queue.mjs'
import {inspect,flows,pack,pathsFor} from './fork.mjs'
function temp(t) {
 const d=mkdtempSync(tmpdir()+'/tasks-')
 t.after(()=>rmSync(d,{recursive:true,force:true}))
 return d
}
test('重複、失敗時の引継ぎ、完了の再読込',async t=>{
 const root=temp(t),sent=[]
 const call=async(n,a)=>{
  if(n==='events_publish') {
   sent.push(a.to)
   return {requestId:'req_0000000'+sent.length}
  }
  return {state:sent.length===1?'failed':'done',result:{requestId:a.requestId,result:'done'}}
 }
 const next=()=>step('k',{title:'test',body:'fixture'},call,root)
 for(let i=0;i<3;i++)assert.equal(await next(),null)
 assert.equal((await next()).state,'done')
 assert.equal((await next()).state,'done')
 assert.deepEqual(sent,['gpt','glm'])
})
test('発行後に切断しても同じ受付を復元',async t=>{
 const root=temp(t)
 let data
 const call=async(n,a)=>{
  if(n==='events_publish'){assert(!data);data=a.data;throw Error('lost')}
  if(n==='events_recent')return {events:[{source:'portal',to:'gpt',data:{...data,requestId:'req_12345678'}}]}
  return {state:'working'}
 }
 const next=()=>step('k',{title:'test',body:'fixture'},call,root)
 await assert.rejects(next,/lost/)
 assert.equal(await next(),null)
 assert.equal(await next(),null)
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
