import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {catalog,headRevision} from './skills.mjs'

test('catalog includes the supplied official skill only with matching content',t=>{
 const home=mkdtempSync(join(tmpdir(),'skill-catalog-'))
 const old=process.env.HOME
 t.after(()=>{
  if(old===undefined)delete process.env.HOME
  else process.env.HOME=old
  rmSync(home,{recursive:true,force:true})
 })
 process.env.HOME=home
 const dir=join(home,'.claude/plugins/cache/claude-plugins-official/sample/1/skills/example-skill')
 mkdirSync(dir,{recursive:true})
 const text='---\nname: example-skill\ndescription: Example\n---\nBody'
 const path=join(dir,'SKILL.md'),uri='skill://example-skill/SKILL.md'
 writeFileSync(path,text)
 const hash=createHash('sha256').update(text).digest('hex')
 const revision=headRevision()
 const official={skills:{'example-skill':{plugin:'sample',version:'1',files:{'SKILL.md':hash}}}}
 const c=catalog({revision,official})
 assert.equal(c.revision,revision)
 assert.equal(c.files.get(uri),text)
 assert.deepEqual(c.skills.find(s=>s.uri===uri).resources,[{uri,digest:'sha256:'+hash,size:Buffer.byteLength(text)}])
 writeFileSync(path,text+'!')
 assert(!catalog({revision,official}).files.has(uri))
})
