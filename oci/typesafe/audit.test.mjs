import {test} from 'node:test'
import assert from 'node:assert/strict'
import {catalog,headRevision,resolve} from './skills.mjs'
import {verifySkill,inventory} from './audit.mjs'
import {run} from './rpc.mjs'
const c=catalog({revision:headRevision(),official:{skills:{}}}), revision=c.revision
const list=await run('skills_list',{},()=>c)
const uri='skill://write-code-with-intent/SKILL.md'
const text=c.files.get(uri)
const reply=(...contents)=>({revision,contents})
const a=text.slice(0,80), b=text.slice(80)
const first={uri,text:a,start:0,end:Buffer.byteLength(a)}
const last={uri,text:b,start:first.end,end:Buffer.byteLength(text)}
test('all parts / ordered chunks / byte ranges / revision / identity / digest',async()=>{
 const verify=(...r)=>verifySkill(list,revision,uri,r)
 assert.equal((await verify(reply(first,last))).text,text)
 assert.equal((await verify(reply(first),reply(last))).text,text)
 for(const responses of [[],[reply()],[reply(first)],[reply(last,first)],[reply(first,first,last)],
  [reply(first,{...last,uri:'other'})],[reply(first,{...last,start:1})],
  [reply(first,{...last,end:last.end+1})],[reply({uri,text:'x'+text.slice(1)})],
  [reply(first),{...reply(last),revision:'stale'}],[reply({uri,text},{uri,text:'extra'})]]){
  await assert.rejects(verify(...responses))
 }
})
test('verify every published resource without assuming one content',async()=>{
 for(const s of list.skills)for(const r of s.resources){
  const v=await verifySkill(list,revision,r.uri,[{revision,contents:[{uri:r.uri,text:c.files.get(r.uri)}]}])
  assert.equal(v.bytes,r.size)
 }
})
test('same names are coalesced, planning defers implementation, inventory starts unconfirmed',async()=>{
 const state='iOS UI改善と敵対的レビューを経てmainに反映。計画のみ。将来は実装も検討'
 const required=['write-code-with-intent','write-code-with-intent','apple-design-review']
 const r=await resolve({state,required},c)
 assert(!r.matches.some(m=>m.name==='write-code-with-intent'))
 assert.equal(r.deferred.filter(m=>m.name==='write-code-with-intent').length,1)
 assert(!JSON.stringify(r.deferred).includes('"text"'))
 assert(inventory(list,r).every(x=>!x.applied&&!x.read&&!x.verified))
 assert.throws(()=>inventory(list,{...r,matches:[...r.matches,...r.matches]}))
 assert((await resolve({state:'コードを修正して'},c)).matches.some(m=>m.name==='write-code-with-intent'))
})
test('primary sources distinct from raw judgment, no implicit unattended action',async()=>{
 const r=await resolve({state:'進捗',required:['report-progress-honestly'],allowTypeSafe:true},c,()=>Object.fromEntries(c.skills.map((s,i)=>['s'+i,{noul:+['report-progress-honestly','advance-while-asleep'].includes(s.frontmatter.name)}])))
 assert.deepEqual(r.matches.map(m=>m.sources),[['required','rule','jev']])
 assert(r.inferred.includes('advance-while-asleep'))
})
test('a plan followed by actual implementation is not plan-only',async()=>{
 const r=await resolve({state:'計画だけでなく実装して',required:['write-code-with-intent']},c)
 assert(r.matches.some(x=>x.name==='write-code-with-intent'))
})
test('download alone cannot be reported as applied',async()=>{
 const {validateLog}=await import('./audit.mjs')
 const selection=await resolve({state:'計画のみ。将来は実装も検討',required:['write-code-with-intent']},c)
 const spec=inventory(list,selection)
 const log=structuredClone(spec)
 for(const row of log){
  row.reason='not applicable to this phase'
  for(const r of row.resources)Object.assign(r,{needed:false,reason:'future phase'})
 }
 assert(validateLog(spec,log))
 const deferred=log.find(r=>r.key.includes('write-code-with-intent'))
 Object.assign(deferred,{verified:true,read:true,applied:true,action:'done'})
 assert.throws(()=>validateLog(spec,log))
 deferred.applied=false
 deferred.read=false
 deferred.verified=false
 Object.assign(log.find(r=>!r.key.includes('write-code-with-intent')),{verified:true,applied:true,action:'download'})
 assert.throws(()=>validateLog(spec,log))
})
test('cancellation overrides a required name, prohibition overrides future work',async()=>{
 const r=await resolve({state:'就寝中の作業は中止',required:['advance-while-asleep']},c)
 assert(!r.matches.some(m=>m.name==='advance-while-asleep'))
 assert.equal((await resolve({state:'今回は計画のみ。実装してもよいか検討'},c)).phase,'plan')
 assert.equal((await resolve({state:'計画のみ。実装してはいけない'},c)).phase,'plan')
})
test('typed evidence must identify the exact resource in a positive receipt',async()=>{
 const {validateLog}=await import('./audit.mjs')
 const r=await resolve({state:'進捗報告'},c)
 const spec=inventory(list,r)
 const log=structuredClone(spec)
 const e=log[0]
 Object.assign(e,{verified:'false',read:'false',applied:true,action:'reported'})
 assert.throws(()=>validateLog(spec,log))
 Object.assign(e,{verified:true,read:true})
 assert.throws(()=>validateLog(spec,log))
 const u=r.matches[0].uri
 e.receipt=await verifySkill(list,revision,u,[reply({uri:u,text:c.files.get(u)})])
 assert.throws(()=>validateLog(spec,log))
 delete e.receipt.text
 assert(validateLog(spec,log))
 e.receipt.digest='wrong'
 assert.throws(()=>validateLog(spec,log))
})
test('private catalog descriptions remain local; a publishing ban still permits implementation planning to end',async()=>{
 const shadow={...c,skills:c.skills.map(s=>({...s,frontmatter:{...s.frontmatter,description:'NOT_FOR_EXPORT'}}))}
 let sent
 const r=await resolve({state:'計画だけでなく実装して。pushは禁止',allowTypeSafe:true},shadow,({questions})=>{
  sent=JSON.stringify(questions)
  return Object.fromEntries(Object.keys(questions).map(k=>[k,{noul:0}]))
 })
 assert.equal(r.phase,'current')
 assert(!sent.includes('NOT_FOR_EXPORT'))
 assert(!sent.includes('未分類'))
})
