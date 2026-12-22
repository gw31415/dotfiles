import {resolve} from './skills.mjs'
import {decide} from './jev.mjs'
import assert from 'node:assert/strict'
export async function run(method,a,loadCatalog){
 if(method==='typesafe_decide'){
  assert(a.allowTypeSafe===true)
  return {answers:await decide(a)}
 }
 const c=loadCatalog()
 const base={resultType:'complete',ttlMs:0,cacheScope:'private'}
 switch(method){
 case 'skills_resolve':return resolve(a,c)
 case 'skills/list':case 'skills_list':return {...base,revision:c.revision,skills:c.skills}
 case 'skills/get':{
  const skill=c.skills.find(s=>s.uri===a.uri)
  assert(skill)
  return {...base,skill}
 }
 case 'resources/list':return {resources:c.skills.map(s=>({uri:s.uri,name:s.frontmatter.name}))}
 case 'resources/read':case 'skills_read':case 'skills_read_resource':
  assert(c.files.has(a.uri))
  return {revision:c.revision,contents:[{uri:a.uri,text:c.files.get(a.uri)}]}
 default:throw Error()
 }
}
