import {checkCatalog,resolve} from './skills.mjs'
import {decide} from './jev.mjs'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {setTimeout as wait} from 'node:timers/promises'
const cases=JSON.parse(readFileSync(new URL(process.env.HOLDOUT==='2'?'./audit-semantic.json':process.env.HOLDOUT==='1'?'./audit-holdout.json':'./audit-cases.json',import.meta.url)))
const fingerprint=createHash('sha256').update(JSON.stringify(cases))
 .update(readFileSync(new URL('./skills.mjs',import.meta.url)))
 .update(readFileSync(new URL('./jev.mjs',import.meta.url))).digest('hex')
const c=checkCatalog(process.argv[2])
for(const [state] of cases){
 let raw, r
 for(let i=0;i<4;i++){
  await wait(1600)
  r=await resolve({state,allowTypeSafe:true},c,async q=>raw=await decide(q))
  if(r.mode==='jev')break
  console.error('fallback',state,r.retryAfterMs)
  if(!r.retryAfterMs||r.retryAfterMs>60000)break
  await wait(r.retryAfterMs+250)
 }
 console.log(JSON.stringify({state,fingerprint,revision:c.revision,mode:r.mode,scores:r.mode==='jev'?Object.fromEntries(c.skills.map((s,i)=>[s.frontmatter.name,raw['s'+i].noul])):null}))
}
