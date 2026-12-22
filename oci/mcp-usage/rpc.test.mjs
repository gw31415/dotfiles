import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {catalog,headRevision} from '../typesafe/skills.mjs'

test('RPC returns the complete list and read envelope and records only the read',t=>{
 const home=mkdtempSync(join(tmpdir(),'skill-rpc-'))
 t.after(()=>rmSync(home,{recursive:true,force:true}))
 const call=(method,args)=>JSON.parse(execFileSync(process.execPath,['rpc.mjs',method],{
  cwd:new URL('.',import.meta.url),env:{...process.env,HOME:home},input:JSON.stringify(args)
 }))
 const revision=headRevision()
 const {skills,files}=catalog({revision,official:{skills:{}}})
 assert.deepEqual(call('skills_list',{}),{resultType:'complete',ttlMs:0,cacheScope:'private',revision,skills})
 const {uri,frontmatter}=skills[0]
 assert.deepEqual(call('skills_read',{uri}),{revision,contents:[{uri,text:files.get(uri)}]})
 const dir=join(home,'.local/state/mcp-usage')
 const events=readdirSync(dir).flatMap(file=>readFileSync(join(dir,file),'utf8').trim().split('\n').map(JSON.parse))
 assert.equal(events.length,1)
 assert.equal(typeof events[0].t,'number')
 assert.deepEqual(events[0],{t:events[0].t,read:frontmatter.name})
})
