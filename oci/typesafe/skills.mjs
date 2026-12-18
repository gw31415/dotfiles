import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {parse} from 'yaml'
import {decide} from './jev.mjs'
import assert from 'node:assert/strict'
const git=(...args)=>execFileSync('git',args,{cwd:new URL('../../',import.meta.url),encoding:'utf8'})
// 作業中のファイルや秘密を配信せず一つのコミットに揃える。
export function catalog(){
 const revision=git('rev-parse','HEAD').trim()
 const roots=JSON.parse(git('show',revision+':.claude-plugin/marketplace.json')).plugins
  // Claude の取得入口を取得先に含めない。
  .filter(p=>p.name!=='ama-skills'&&typeof p.source==='string').map(p=>p.source.replace(/^\.\//,'')+'/skills/')
 const files=new Map(),entries=new Map()
 for(const line of git('ls-tree','-r',revision,'--',...roots).split('\n')){
  const m=line.match(/^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/)
  if(!m)continue
  const root=roots.find(r=>m[2].startsWith(r))
  if(!root)continue
  const path=m[2].slice(root.length),name=path.split('/')[0]
  if(!/^[a-z0-9-]+$/.test(name)||!/^[-a-zA-Z0-9_./]+\.(md|sh|yaml|svg)$/.test(path))continue
  const uri='skill://'+path
  assert(!files.has(uri))
  const text=git('cat-file','blob',m[1])
  files.set(uri,text)
  if(!entries.has(name))entries.set(name,{uri:'skill://'+name+'/SKILL.md',resources:[]})
  const entry=entries.get(name)
  if(uri===entry.uri){
   entry.frontmatter=parse(text.split(/^---\s*$/m)[1])
   assert(entry.frontmatter.name===name && entry.frontmatter.description)
  }
  entry.resources.push({uri,digest:'sha256:'+createHash('sha256').update(text).digest('hex'),size:Buffer.byteLength(text)})
 }
 const skills=[...entries.values()].filter(x=>x.frontmatter)
 assert(skills.length)
 return {skills,files,revision}
}
const rules=[
 [/(定期|cron|スケジュール).*(失敗|エラー|障害)/i,'job-failures'],
 [/直リンク|管理画面.*(リンク|URL)|コンソール.*(案内|開)/i,'one-tap-links'],
 [/musicbrainz|beets|音楽タグ|音声タグ/i,'beets'],
 [/(初回|初めて|初期設定).*(CLI|コマンド)|(CLI|コマンド).*(初回|初めて|初期設定)/i,'host-cli-first-run'],
 [/依存.*追加|パッケージ.*導入|npm (i|install) /i,'mekiki-gate'],
 [/スキル.*(追加|登録|作成|移行|更新)/,'publish-skill'],
 [/MCP.*(ポータル|portal)/i,'mcp-portal'],
 [/Hue|エアコン|シーリングライト/i,'home'],
 [/MotionScript/i,'motionscript'],
 [/push|git\b|コミット|マージ|リベース|ブランチ|プッシュ|\bpr\b|mainに/i,'git-workflow-by-stage'],
 [/実装|修正|直して|高速化|リファクタ|改善|バグ|機能追加|コード変更|fix |implement|optimi[sz]e/i,'git-workflow-by-stage no-backup-under-git research-before-implementation'],
 [/vim/i,'vim-plugin-design'],
 [/敵対的|adversarial/i,'adversarial-review'],
 [/\bUI\b|画面設計|デザイン/i,'apple-design-review'],
 [/デプロイ|OCI|Raspberry|Macに/i,'reach machine-config'],
 [/カード作成|暗記カード|医学カード|病気.*カード/i,'create-medical-recall-cards']
]
export async function resolve({state,required=[],allowTypeSafe=false},c=catalog(),judge=decide){
 assert(typeof state==='string'&&state.trim()&&Array.isArray(required))
 const ids=c.skills.map(x=>x.frontmatter.name)
 const picked=new Set(required)
 for(const [re,names] of rules)if(re.test(state))for(const n of names.split(' '))picked.add(n)
 const questions=Object.fromEntries(c.skills.map(({frontmatter:f},i)=>['s'+i,{type:'noul',instructions:'依頼が次の対象作業を具体的に含む。単なる挨拶・無関係・言及のみ・明示的に否定された場合は偽。'+f.description}]))
 let mode='local'
 if(allowTypeSafe===true){
  try{
   const a=await judge({state,questions})
   for(const [i,n] of ids.entries()){
    const p=a['s'+i]?.noul
    assert(p>=0&&p<=1)
    if(p>=0.65)picked.add(n)
   }
   mode='jev'
  }catch{mode='fallback'}
 }
 const matches=[...picked].map(name=>{
  const uri='skill://'+name+'/SKILL.md'
  assert(ids.includes(name)&&c.files.has(uri))
  return {name,uri,text:c.files.get(uri)}
 })
 return {revision:c.revision,mode,matches,candidates:c.skills.filter(x=>!picked.has(x.frontmatter.name)).map(x=>x.frontmatter)}
}
