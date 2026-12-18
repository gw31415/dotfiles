import {record} from '../mcp-usage/observations.mjs'
import {catalog,resolve} from './skills.mjs'
import {decide} from './jev.mjs'
import assert from 'node:assert/strict'
export async function run(method,a){
 if(method==='typesafe_decide'){
  assert(a.allowTypeSafe===true)
  return {answers:await decide(a)}
 }
 const c=catalog()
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
if(import.meta.main){
 try{
  let s=''
  for await(const chunk of process.stdin.setEncoding('utf8'))s+=chunk
  const method=process.argv[2], args=JSON.parse(s||'{}')
  const result=await run(method,args)
  record(method,args,result)
  console.log(JSON.stringify(result))
 }catch{process.exitCode=1}
}
