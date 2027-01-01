import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Hub} from '../../cloudflare/event-hub/hub/core.ts'
import {config} from '../../cloudflare/event-hub/src/config.ts'
import {handleMessage} from '../../cloudflare/event-hub/hub/mcp.ts'
import {clock,fakeReceiver,memorySql} from '../../cloudflare/event-hub/test/helpers.ts'
import {begin,end,workers} from './smoke.mjs'

const local=()=>{
  const sql=memorySql(), now=()=>Date.now(), make=()=>new Hub(sql,config,{transport:fakeReceiver().transport,now})
  const state={hub:make()}
  return {state,swap:()=>{state.hub=make()},call:async(name,args)=>{
    const r=(await handleMessage(state.hub,'portal',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},new Headers())).result
    if(r.isError) throw Error(r.content[0].text)
    return JSON.parse(r.content[0].text)
  }}
}
test('試しの依頼は、今の受付で途中の入れ替えをまたいで終わる',async()=>{
  const {call,swap}=local(), half=await begin(call)
  swap()
  await end(call,half)
})
test('証拠の無い完了を通す受付や、二度目の完了を通す受付では、試しが落ちる',async()=>{
  const {call}=local()
  for(const edit of [r=>({...r,accepted:true}),r=>({...r,missing:[]})]) {
    const half=await begin(call)
    await assert.rejects(end(async(n,a)=>{const r=await call(n,a);return n==='tasks_finish'?edit(r):r},half))
  }
})
test('受け手が働かなければ落ち、ほかの作業で順番が来ないだけなら、つながり直していれば通る',async()=>{
  const at=Date.now(), fake=socket=>async name=>name==='events_status'?{sockets:[{principal:'gpt',...socket}]}:{taskId:'t',state:'waiting'}
  const go=socket=>workers(fake(socket),{names:['gpt'],limit:0,after:at})
  await go({openJobs:1,downSince:null,lastUp:new Date(at+1).toISOString()})
  for(const bad of [{openJobs:0,downSince:null,lastUp:new Date(at+1).toISOString()},{openJobs:1,downSince:null,lastUp:new Date(at-1).toISOString()},{openJobs:1,downSince:'x',lastUp:new Date(at+1).toISOString()}])
    await assert.rejects(go(bad))
  await workers(async()=>({taskId:'t',state:'done'}),{names:['gpt'],limit:0})
  await assert.rejects(workers(async name=>name==='events_status'?{}:{taskId:'t',state:'failed'},{names:['gpt'],limit:0}))
})
