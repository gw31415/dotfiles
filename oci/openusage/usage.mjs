import {usage as jevUsage} from "../typesafe/jev.mjs"
// OpenUsage ecfa390 の ZAIUsageMapper / ZAIResetsMapper を Linux に移植。
// MIT, Copyright (c) 2026 Robin Ebers, LICENSE.OpenUsage
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdir,readFile,writeFile,rename} from 'node:fs/promises'
import {homedir} from 'node:os'
const home=homedir(), bin=home+'/.local/libexec/openusage/v0.87.0/codexbar'
const num=x=>Number.isFinite(x)?x:null
const iso=x=>x!=null&&Number.isFinite(new Date(x).getTime())?new Date(x).toISOString():null
const label=x=>typeof x==='string'&&/^[a-zA-Z0-9 ._+/-]{1,64}$/.test(x)?x:null
const percent=x=>num(x)==null?null:Math.max(0,Math.min(100,100-x))
export function zaiWindows(limits){
 return limits?.filter(x=>['TOKENS_LIMIT','CREDIT_LIMIT','TIME_LIMIT'].includes(x.type)).map(x=>({
  meter:x.type,windowMinutes:({3:60,4:1440,6:10080}[x.unit]*x.number)||null,
  calendarMonths:x.unit===5?num(x.number):null,remainingPct:percent(x.percentage),
  remaining:num(x.remaining),limit:num(x.usage),resetAt:iso(x.nextResetTime)
 }))??null
}
export function zaiTickets(data,now){
 if(!data)return null
 const result=[]
 for(const key of ['fiveHourResets','weekResets']){
  if(!Array.isArray(data[key]))return null
  for(const record of data[key]){
   if(record.available!==true)continue
   const expiry=iso(record.expireTime?.replace(' ','T')+'+08:00')
   if(!expiry)return null
   if(Date.parse(expiry)>now)result.push({windowMinutes:key==='fiveHourResets'?300:10080,expiresAt:expiry})
  }
 }
 return result.sort((a,b)=>a.expiresAt.localeCompare(b.expiresAt))
}
export function codexPlan(row,cost){
 const u=row?.usage,t=row?.resetCredits
 return {provider:'openai',sharedBy:['ChatGPT','Codex'],plan:label(u?.loginMethod),
  windows:u?[u.primary,u.secondary,u.tertiary].filter(Boolean).map(w=>({windowMinutes:num(w.windowMinutes),remainingPct:percent(w.usedPercent),resetAt:iso(w.resetsAt)})):null,
  credits:row?.credits?.balanceReadSucceeded===false?null:num(row?.credits?.remaining),
  resets:t?{available:num(t.available),nextExpiresAt:iso(t.nextExpiresAt)}:null,
  cost:{scope:'OCI Codex local logs',days:num(cost?.historyDays),tokens:num(cost?.history?.totalTokens),
    estimatedApiUSD:cost?.history?.provenance==='listPriceEstimate'?num(cost.history.costUSD):null,chargedUSD:null}}
}
async function bar(...args){
 const {stdout}=await promisify(execFile)(bin,[...args,'--provider','codex','--json'],{timeout:35000,maxBuffer:2**22})
 return JSON.parse(stdout)[0]
}
async function zai(path){
 const key=JSON.parse(await readFile(home+'/.config/glm-hub/secrets.json','utf8')).zaiApiKey
 if(!key)throw Error('missing key')
 const response=await fetch('https://api.z.ai/api/'+path,{headers:{Authorization:'Bearer '+key},redirect:'error',signal:AbortSignal.timeout(15000)})
 if(!response.ok)throw Error('unavailable')
 const x=await response.json()
 if(x.code!==200||x.success===false)throw Error('invalid response')
 return x.data
}
const cn=ms=>new Date(ms+8*3600000).toISOString().slice(0,19).replace('T',' ')
export async function collect(){
 const now=Date.now(),start=now-7*86400000
 const range=new URLSearchParams({startTime:cn(start),endTime:cn(now)})
 const [usage,cost,quota,reset,subs,stats]=await Promise.all([
  bar('usage','--source','oauth'),bar('cost','--days','7','--summary-only'),
  zai('monitor/usage/quota/limit'),zai('biz/customer-package-reset/list?targetType=PERSONAL'),
  zai('biz/subscription/list'),zai('monitor/usage/model-usage?'+range)
 ].map(p=>p.catch(()=>null)))
 const openai=codexPlan(usage,cost)
 const tickets=zaiTickets(reset,now)
 const z={provider:'zai',plan:label(subs?.find?.(x=>x.inCurrentPeriod)?.productName??quota?.level),
  windows:zaiWindows(quota?.limits),resets:tickets?{available:tickets.length,tickets}:null,
  cost:{scope:'Z.ai account',from:iso(start),to:iso(now),tokens:num(stats?.totalUsage?.totalTokensUsage),
   calls:num(stats?.totalUsage?.totalModelCallCount),chargedUSD:null},
  contracts:subs?.map?.(x=>({cycle:label(x.billingCycle),payment:label(x.paymentType),amount:num(x.actualPrice),
   renewalAmount:num(x.renewPrice),currency:label(x.currency),renewalDate:/^\d{4}-\d\d-\d\d$/.test(x.nextRenewTime)?x.nextRenewTime:null,
   inCurrentPeriod:x.inCurrentPeriod===true,autoRenew:x.autoRenew===1?true:x.autoRenew===0?false:null}))??null}
 const report={asOf:iso(now),plans:[openai,z,await jevUsage(now)]}
 const dir=home+'/.local/state/openusage',tmp=dir+'/snapshot.'+process.pid
 await mkdir(dir,{recursive:true,mode:0o700})
 await writeFile(tmp,JSON.stringify(report),{mode:0o600,flag:'wx'})
 await rename(tmp,dir+'/snapshot.json')
 if([openai,z].some(x=>!x.windows?.length||!x.resets||x.cost.tokens===null))throw Error('incomplete usage snapshot')
}
if(import.meta.main)await collect()
