import {homedir} from 'node:os'
import {readFile,stat,appendFile,mkdir} from 'node:fs/promises'
import assert from 'node:assert/strict'
const keyFile=homedir()+'/.config/typesafe/api-key'
const dir=homedir()+'/.local/state/typesafe'
export const model='jev-1.16.0'
export async function ready(){
 const s=await stat(keyFile).catch(()=>null)
 return !!s && s.isFile() && s.size>1 && !(s.mode&0o077) && s.uid===process.getuid()
}
// Retry only explicit transient server rejections. Never replay an ambiguous timeout.
export async function requestDecision(send,wait=ms=>new Promise(done=>setTimeout(done,ms)),remaining=()=>8000){
 for(let attempt=0;;attempt++){
  const response=await send()
  if(response.ok)return response
  const status=response.status
  await response.body?.cancel()
  if(![502,503,529].includes(status))throw Error('Jev HTTP '+status)
  const retry=response.headers?.get('retry-after')
  const delay=!retry?0:/^\d+$/.test(retry)?Number(retry)*1000:Math.max(0,Date.parse(retry)-Date.now())
  const pause=Math.max(delay,500*2**attempt)
  if(attempt>=2||!Number.isFinite(delay)||delay>2000||pause>=remaining())throw Object.assign(Error('Jev HTTP '+status),{retryAfterMs:pause})
  await wait(pause)
 }
}
export async function decide({state,questions}){
 assert(await ready(),'missing or insecure TypeSafe key file')
 const key=(await readFile(keyFile,'utf8')).trim()
 assert(key && typeof state==='string' && state.length<=3000)
 const ids=Object.keys(questions)
 assert(ids.length && ids.length<=64 && JSON.stringify(questions).length<=32000)
 for(const id of ids){
  const q=questions[id]
  assert(/^[a-z][a-z0-9_]{0,63}$/.test(id)&&['choice','score','noul'].includes(q.type))
  assert(typeof q.instructions==='string'&&Object.keys(q).every(k=>['instructions','type','criteria'].includes(k)))
  if(q.type==='noul')assert(q.criteria===undefined)
  else assert(typeof q.criteria==='object'&&Array.isArray(q.criteria)===(q.type==='score')&&Object.values(q.criteria).every(v=>typeof v==='string'))
 }
 const deadline=performance.now()+8000
 const signal=AbortSignal.timeout(8000)
 const response=await requestDecision(()=>fetch('https://api.typesafe.ai/v1/systemone',{method:'POST',redirect:'error',
  headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
  body:JSON.stringify({model,state,questions}),signal}),undefined,()=>deadline-performance.now())
 const {answers,usage}=await response.json()
 const tokens=usage?.input_tokens
 assert(Number.isSafeInteger(tokens)&&tokens>=0)
 await mkdir(dir,{recursive:true,mode:0o700})
 await appendFile(dir+'/usage.jsonl',JSON.stringify({at:Date.now(),tokens,model})+'\n',{mode:0o600})
 for(const id of ids){
  const t=questions[id].type,v=answers[id]?.[t]
  assert(t==='choice'?Object.hasOwn(questions[id].criteria,v):Number.isFinite(v))
 }
 return answers
}
export async function usage(now,file=dir+'/usage.jsonl'){
 const from=now-7*86400000
 const rows=await readFile(file,'utf8').then(s=>s.trim().split('\n').filter(Boolean).map(x=>JSON.parse(x)).filter(x=>x.at>=from&&x.at<=now)).catch(()=>null)
 const tokens=rows?.reduce((n,x)=>n+x.tokens,0)??null
 return {provider:'typesafe',model,configured:await ready(),windows:null,resets:null,plan:null,
 cost:{scope:'OCI Jev metered responses only',from:new Date(from),to:new Date(now),calls:rows?.length??null,tokens,estimatedUSD:tokens===null?null:tokens*0.042/1e6,chargedUSD:null}}
}
