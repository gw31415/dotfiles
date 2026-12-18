export async function verifySkill(list,revision,uri,replies) {
 const check=(ok,why)=>{if(!ok)throw Error(why)}
 check(list.resultType==='complete' && !!revision && list.revision===revision,'catalog')
 const refs=list.skills.flatMap(s=>s.resources).filter(r=>r.uri===uri)
 check(refs.length===1 && replies.length>0,'uri')
 const meta=refs[0], encoder=new TextEncoder()
 let text='',bytes=0,parts=0
 for(const response of replies){
  check(response.revision===revision && Array.isArray(response.contents) && response.contents.length,'revision or empty')
  for(const part of response.contents){
   check(part.uri===uri && typeof part.text==='string' && part.text.length>0 && part.text.isWellFormed(),'content')
   const size=encoder.encode(part.text).length
   if(replies.length>1 || part.start!==undefined || part.end!==undefined)
    check(part.start===bytes && part.end===bytes+size,'range')
   bytes+=size
   check(bytes<=meta.size,'overflow')
   parts++
   text+=part.text
  }
 }
 check(bytes===meta.size,'size')
 const hash=await crypto.subtle.digest('SHA-256',encoder.encode(text))
 const digest='sha256:'+Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('')
 check(digest===meta.digest,'hash')
 return {revision,uri,digest,bytes,parts,text}
}

// Build a per-request inventory. A verified download is not evidence of reading.
export function inventory(list,result){
 if(!result.revision||list.revision!==result.revision||list.resultType!=='complete')throw Error('version')
 const seen=new Set()
 return [...result.matches,...result.deferred].map(m=>{
  const key=result.revision+' '+m.uri
  if(seen.has(key))throw Error('duplicate')
  seen.add(key)
  const skill=list.skills.find(s=>s.uri===m.uri)
  if(!skill||skill.frontmatter.name!==m.name)throw Error('identity')
  const main=skill.resources.find(x=>x.uri===m.uri)
  const resources=skill.resources.filter(r=>r.uri!==m.uri).map(({uri,size,digest})=>({uri,size,digest,needed:null,reason:null,verified:false,read:false}))
  return {key,size:main.size,digest:main.digest,source:m.sources,phase:result.phase,verified:false,read:false,resources,applied:false,action:null,reason:m.reason??null}
 })
}

// Validate human/agent attestations separately; a hash never proves understanding.
function evidence(s,e,key){
 if(typeof e.verified!=='boolean'||typeof e.read!=='boolean'||(e.read&&!e.verified))throw Error('flags')
 const r=e.receipt
 if(r&&Object.keys(r).some(k=>!['revision','uri','digest','bytes','parts'].includes(k)))throw Error('unexpected receipt field')
 if(e.verified&&(!r||r.revision+' '+r.uri!==key||r.digest!==s.digest||r.bytes!==s.size||!Number.isSafeInteger(r.parts)||r.parts<1))throw Error('receipt')
}
export function validateLog(expected,entries) {
 if(entries.length!==expected.length)throw Error('missing skill')
 for(const spec of expected){
  const found=entries.filter(e=>e.key===spec.key)
  if(found.length!==1)throw Error('identity')
  const e=found[0]
  if(e.phase!==spec.phase||JSON.stringify(e.source)!==JSON.stringify(spec.source))throw Error('attribution')
  if(spec.reason&&(e.verified||e.read||e.receipt||e.resources.some(r=>r.verified||r.read||r.receipt)))throw Error('premature fetch')
  evidence(spec,e,spec.key)
  if(typeof e.applied!=='boolean')throw Error('application flag')
  if(e.applied&&(!e.read||!e.action?.trim()||spec.reason))throw Error('unread or deferred')
  if(!e.applied&&!e.reason?.trim())throw Error('missing reason')
  if(e.resources.length!==spec.resources.length)throw Error('missing reference')
  for(const ref of spec.resources){
   const rows=e.resources.filter(x=>x.uri===ref.uri)
   const r=rows[0]
   if(rows.length!==1||typeof r.needed!=='boolean'||!r.reason?.trim())throw Error('reference decision')
   if(!r.needed&&(r.verified||r.read||r.receipt))throw Error('unnecessary reference')
   evidence(ref,r,spec.key.split(' ')[0]+' '+ref.uri)
   if(e.applied&&r.needed&&(!r.verified||!r.read))throw Error('missing evidence')
  }
 }
 return true
}
