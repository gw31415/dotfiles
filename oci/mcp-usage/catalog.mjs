import {execFileSync} from 'node:child_process'
import {catalog,headRevision} from '../typesafe/skills.mjs'
import assert from 'node:assert/strict'

export function snapshot(revision=headRevision()){
 assert(/^[a-f0-9]{40}$/.test(revision))
 const official=JSON.parse(execFileSync('git',['show',revision+':oci/mcp-usage/official.json'],
  {cwd:new URL('../../',import.meta.url),encoding:'utf8'}))
 return {revision,official}
}

export const loadCatalog=()=>catalog(snapshot())

// Optional JSON argument for standalone audit and evaluation commands.
if(import.meta.main)console.log(JSON.stringify(snapshot(process.argv[2])))
