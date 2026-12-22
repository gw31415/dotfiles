import {record} from './observations.mjs'
import {loadCatalog} from './catalog.mjs'
import {run} from '../typesafe/rpc.mjs'

if(import.meta.main){
 try{
  let s=''
  for await(const chunk of process.stdin.setEncoding('utf8'))s+=chunk
  const method=process.argv[2], args=JSON.parse(s||'{}')
  const result=await run(method,args,loadCatalog)
  record(method,args,result)
  console.log(JSON.stringify(result))
 }catch{process.exitCode=1}
}
