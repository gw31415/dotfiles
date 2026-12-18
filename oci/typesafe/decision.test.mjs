import {test} from 'node:test'
import assert from 'node:assert/strict'
import {resolve,catalog} from './skills.mjs'
import {run} from './rpc.mjs'
import {work} from './worker.mjs'
import {usage} from './jev.mjs'
const c=catalog()
test('原本とリソースは同じ版に限定',async()=>{
 assert(c.skills.some(s=>s.frontmatter.name==='git-workflow-by-stage'))
 for(const s of c.skills)for(const r of s.resources)assert.equal(Buffer.byteLength(c.files.get(r.uri)),r.size)
 await assert.rejects(run('resources/read',{uri:'skill://dev/../../etc/passwd'}))
})
test('障害でも必須手順と候補を返し未承認では外部送信しない',async()=>{
 let calls=0
 for(const allowTypeSafe of [true,false]){
 const r=await resolve({state:'実装して',allowTypeSafe,required:['adversarial-review']},c,()=>{calls++;throw Error()})
 assert.equal(r.matches.length,4)
 assert.equal(r.candidates.length,c.skills.length-4)
 assert.equal(r.mode,allowTypeSafe?'fallback':'local')
 }
 assert.equal(calls,1)
})
test('判断以外を取得せず同意がないと送信しない',async()=>{
 let calls=0
 for(const allowTypeSafe of [true,false]){
 const call=async(name,a)=>{
 if(name==='tasks_claim'){
 assert.deepEqual(a.capabilities,['typed-decision'])
 return {task:{requestId:'a',body:JSON.stringify({allowTypeSafe,questions:{x:{type:'noul'}}})}}
 }
 assert.equal(name,'tasks_finish')
 assert.equal(a.requestId,'a')
 assert.equal(a.result,allowTypeSafe?'done':'failed')
 return {accepted:true}
 }
 await work(call,()=>{calls++;return {x:{noul:.9}}})
 }
 assert.equal(calls,1)
})
test('履歴がない場合の料金は不明',async()=>assert.equal((await usage(Date.now(),'/dev/null/missing')).cost.tokens,null))
