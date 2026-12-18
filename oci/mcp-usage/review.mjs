import {day} from './observations.mjs'

export function review(calls,events,skills,now=Date.now()) {
  const groups=new Map(), modes=new Map(), used=new Set()
  function add(target,key,t,error=false,rework=false) {
    const id=JSON.stringify([target,key])
    if(!groups.has(id)) groups.set(id,{target,key,count:0,errors:0,rework:0,dates:new Set()})
    const g=groups.get(id)
    g.count++
    if(error) g.errors++
    if(rework) g.rework++
    g.dates.add(day(t))
  }
  const clients=new Map()
  for(const c of calls) {
    if(!clients.has(c.client)) clients.set(c.client,{calls:0,errors:0,times:[],first:Infinity,last:0})
    const stats=clients.get(c.client)
    stats.calls++
    stats.first=Math.min(stats.first,c.t)
    stats.last=Math.max(stats.last,c.t)
    if(c.status==='error') stats.errors++
    if(Number.isFinite(c.d) && c.d>=0) stats.times.push(c.d)
    if(!c.tool) continue
    add('tool',[c.client,c.server,c.tool],c.t,c.status==='error')
  }
  const active=new Set()
  for(const e of events) {
    if(e.read) { used.add(e.read); continue }
    active.add(day(e.t))
    modes.set(e.mode,(modes.get(e.mode)||0)+1)
    for(const name of e.selected) used.add(name)
    for(const name of e.inferred) add('model-selection',name,e.t)
    if(e.topics.length) add('workflow',[e.phase,...e.topics,...e.selected.slice().sort()],e.t,false,e.rework)
  }
  const candidates=[], summary=[]
  for(const {dates,...g} of groups.values()) {
    const row={...g,days:dates.size}
    summary.push(row)
    if(g.errors>=3 && dates.size>=2) candidates.push({...row,action:'inspect-tool-and-add-regression-test'})
    if(g.target!=='workflow') continue
    if(g.rework) candidates.push({...row,action:'investigate-rework'})
    if(g.count>=3 && dates.size>=3) {
      const target=g.key.slice(1).find(k=>['automation','config','tool','test','skill'].includes(k))||'skill'
      candidates.push({...row,action:'review-'+target})
    }
  }
  // Sparse or newly started telemetry cannot establish even provisional inactivity.
  if(active.size>=14 && events.some(e=>e.mode && e.t<=now-30*86400e3))
    for(const name of skills) if(!used.has(name)) candidates.push({target:'skill',key:name,action:'verify-before-retirement'})
  const usage=Array.from(clients,([client,{calls,errors,times,first,last}])=>{
    times.sort((a,b)=>a-b)
    const quantile=p=>times[Math.ceil(times.length*p)-1]??null
    return {client,first,last,calls,errors,errorRate:errors/calls,timed:times.length,p50Ms:quantile(.5),p95Ms:quantile(.95)}
  })
  return {usage,activeDays:active.size,modes:Object.fromEntries(modes),summary,candidates}
}
