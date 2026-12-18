import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {history,observation} from './observations.mjs'
import {review} from './review.mjs'
const day=86400e3
const event=t=>observation('skills_resolve',{state:'自動化の再修正 private-string'},{
  mode:'jev',phase:'current',matches:[{name:'used',text:'private-string'}],inferred:['used']},t)

test('only controlled labels survive; multiple days required',()=>{
  const e=event(day)
  assert(!JSON.stringify(e).includes('private-string'))
  assert.equal(observation('typesafe_decide',{},{}),undefined)
  const actions=events=>review([],events,[]).candidates.map(c=>c.action)
  assert.deepEqual(actions([e,e,e]),['investigate-rework'])
  assert.deepEqual(actions([e,event(day*2),event(day*3)]),['investigate-rework','review-automation'])
})
test('retirement requires history and excludes read or selected skills',()=>{
  const candidates=events=>review([],events,['unused','used','read'],day*32).candidates.filter(c=>c.target==='skill')
  assert.deepEqual(candidates([event(day)]),[])
  const events=Array.from({length:14},(_,i)=>event(day*(i+1)))
  assert.deepEqual(candidates([...events,{t:day,read:'read'}]).map(c=>c.key),['unused'])
})
test('expired partitions removed, partial records counted',()=>{
  const dir=mkdtempSync(join(tmpdir(),'usage-'))
  try {
    const old=join(dir,'1970-01-01.jsonl')
    writeFileSync(old,'{}')
    writeFileSync(join(dir,'1970-01-02.jsonl'),JSON.stringify(event(day))+'\n{')
    assert.deepEqual(history(day,dir),{events:[event(day)],invalid:1})
    assert(!existsSync(old))
  } finally {rmSync(dir,{recursive:true})}
})
test('distinct clients and servers do not share failure counts',()=>{
  const c={tool:'read',server:'a',client:'b',status:'error',t:day}
  const rows=[c,{...c,t:2*day},{...c,client:'c'},{...c,server:'x'}]
  assert.equal(review(rows,[],[]).candidates.length,0)
  assert.equal(review([...rows,c],[],[]).candidates.length,1)
})
test('missing timing does not lower client percentiles',()=>{
  const row={client:'openai-mcp',t:10}
  const {usage}=review([row,{...row,d:17},{...row,d:9,status:'error'}],[],[])
  assert.deepEqual(usage,[{client:row.client,first:10,last:10,calls:3,errors:1,errorRate:1/3,timed:2,p50Ms:9,p95Ms:17}])
})
