import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {checkCatalog,resolve} from './skills.mjs'
const cases=JSON.parse(readFileSync(new URL(process.env.HOLDOUT==='2'?'./audit-semantic.json':process.env.HOLDOUT==='1'?'./audit-holdout.json':'./audit-cases.json',import.meta.url)))
const fingerprint=createHash('sha256').update(JSON.stringify(cases))
 .update(readFileSync(new URL('./skills.mjs',import.meta.url)))
 .update(readFileSync(new URL('./jev.mjs',import.meta.url))).digest('hex')
const rows=readFileSync(process.argv[2],'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
const c=checkCatalog(process.argv[3]), ids=c.skills.map(s=>s.frontmatter.name)
assert(rows.every(r=>r.revision===c.revision&&r.fingerprint===fingerprint),'catalog revision mismatch')
const stats={}
const seen=new Set()
function score(label,state,gold,got){
 const m=stats[label]??={cases:0,tp:0,fp:0,fn:0,extra:0,negative:0,negativeHit:0}
 const fp=got.filter(n=>!gold.includes(n)),fn=gold.filter(n=>!got.includes(n))
 m.cases++;m.tp+=got.length-fp.length;m.fp+=fp.length;m.fn+=fn.length
 m.extra+=Number(fp.length>0)
 if(!gold.length){m.negative++;m.negativeHit+=Number(got.length>0)}
 if(process.env.DETAIL)console.log(JSON.stringify({label,state,got,fp,fn}))
}
for(const [state,gold,min,current] of cases){
 assert(!seen.has(state));seen.add(state)
 const group=rows.filter(x=>x.state===state)
 assert.equal(group.length,1)
 const {mode,scores}=group[0]
 score('local-all',state,gold,(await resolve({state},c)).matches.map(m=>m.name))
 if(mode!=='jev'){console.error('external not scored',state);continue}
 const local=await resolve({state},c)
 score('local',state,gold,local.matches.map(m=>m.name))
 assert(ids.every(n=>Number.isFinite(scores[n])&&scores[n]>=0&&scores[n]<=1))
 const raw=ids.filter(n=>scores[n]>=0.65)
 score('raw',state,gold,raw)
 if(!['1','2'].includes(process.env.HOLDOUT)){
  score('raw+min',state,gold,[...new Set([...raw,...min])])
  score('raw+current',state,gold,[...new Set([...raw,...current])])
 }
 for(const [label,required] of Object.entries({none:[],min,current})){
  if(['1','2'].includes(process.env.HOLDOUT)&&['min','current'].includes(label))continue
  const r=await resolve({state,required,allowTypeSafe:true},c,async()=>Object.fromEntries(ids.map((n,i)=>['s'+i,{noul:scores[n]}])))
  assert.equal(r.mode,'jev')
  score(label,state,gold,r.matches.map(m=>m.name))
 }
}
assert.equal(rows.length,cases.length)
for(const [name,m] of Object.entries(stats)){
 const {tp,fp,fn,extra,cases}=m
 console.log(name,JSON.stringify({...m,recall:tp/(tp+fn),precision:tp/(tp+fp),over:extra/cases}))
}
if(!stats.raw||stats.raw.cases!==cases.length)process.exitCode=1
