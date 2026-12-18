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
// The state is an anonymized task summary, never an authorization.
const sleepRequest = /就寝|寝て|寝る|離席|不在|睡眠|while (?:I(?:'m| am) )?(?:asleep|away|sleep)/i
const passive = /説明(?:して|だけ|する|を|が欲しい)|引用|操作禁止|実行しない|計画のみ|計画だけ|依頼文|文面|翻訳|例文|要約|書き換え|do not|don't|only explain/i
const stop = /(?:進め|続け|任せ|実行し|修正し|作業し)(?:て)?(?:ない|ず|ません|ほしくない)|(?:作業|進行|実行|続行)(?:は|を|が)?(?:不要|禁止|中止|停止|しない)|やめて|取り消/i
function requestsUnattended(summary){
 // Check the requested action separately from instructions for the later report.
 if(/「[^」]*」(?:を|の)?(?:翻訳|要約|説明|引用)/.test(summary))return false
 const clauses=summary.split(/[。！？!?;；\n]|[、,](?=\s*(?:朝|起床|翌|結果|報告|連絡|途中|進捗|完了後|後で|その後|終わったら))/)
 // Prohibitions on a separate action (e.g. publishing) are not a cancellation.
 if(clauses.some(s=>/^(?:ただし|やっぱり|やはり)?(?:全体|全作業|作業|自律進行|続行)?(?:を|は)?(?:やめて|中止|取り消し|停止|続けないで)/.test(s.trim())))return false
 return clauses.some(unattendedClause)
}
function unattendedClause(state){
 if(passive.test(state)||stop.test(state)||!sleepRequest.test(state))return false
 return /進め(?:て|る)|続け(?:て|る)|続行(?:して|する|を依頼|を?お願い)|自律進行(?:して|を依頼|する|を?お願い)|任せ(?:る|たい)|(?:実行|完了|実施|作業|対応|修正|実装|検証|テスト|処理|開発|調査)(?:を)?(?:して|する|お願い)|やって|終わらせて|keep working|continue/i.test(state)
}
const rules=[
 [/進捗|状況報告|完了報告|停滞|引き継ぎ|承認待ち|progress (?:report|update)/i,'report-progress-honestly'],
 [/方針相談|計画のみ|計画だけ|比較.*(?:案|判断)|開発計画/,'decision-summary'],
 [/コード(?:の|を)?作成|リポジトリ.*(?:追加|変更)/,'write-code-with-intent deliver-repo-work-reliably'],
 [/コード(?:の)?レビュー|テスト設計|コミット(?:文|メッセージ)|code review/i,'write-code-with-intent'],
 [/push|プッシュ|リポジトリ.*(?:着手|変更|引継|引き継)/i,'deliver-repo-work-reliably'],
 [/スキル.*(?:重複|適用漏れ|見直|効いていない)/,'skill-review'],
 [/(定期|cron|スケジュール).*(失敗|エラー|障害)/i,'job-failures'],
 [/直リンク|管理画面.*(リンク|URL)|コンソール.*(案内|開)/i,'one-tap-links'],
 [/musicbrainz|beets|音楽タグ|音声タグ/i,'beets'],
 [/(初回|初めて|初期設定).*(CLI|コマンド)|(CLI|コマンド).*(初回|初めて|初期設定)/i,'host-cli-first-run'],
 [/依存.*追加|パッケージ.*導入|npm (i|install) /i,'mekiki-gate'],
 [/スキル.*(追加|登録|作成|移行|更新|統合|一元化)/,'publish-skill'],
 [/MCP.*(ポータル|portal)/i,'mcp-portal'],
 [/Hue|エアコン|シーリングライト/i,'home'],
 [/MotionScript/i,'motionscript'],
 [/push|git\b|コミット|マージ|リベース|ブランチ|プッシュ|\bpr\b|mainに/i,'git-workflow-by-stage'],
 [/改善/i,'git-workflow-by-stage no-backup-under-git research-before-implementation'],
 [/実装|修正|改修|直して|高速化|リファクタ|バグ|不具合|機能(?:を)?追加|コード(?:の|を)?変更|fix |implement|optimi[sz]e/i,'git-workflow-by-stage no-backup-under-git research-before-implementation write-code-with-intent deliver-repo-work-reliably'],
 [/vim/i,'vim-plugin-design'],
 [/敵対的|adversarial/i,'adversarial-review'],
 [/\bUI\b|UI改善|画面設計|デザイン|(?:iOS|SwiftUI|iPadOS).*画面/i,'apple-design-review'],
 [/デプロイ|OCI|Raspberry|Macに/i,'reach machine-config'],
 [/カード作成|暗記カード|医学カード|(?:病気|医学|医師国|国試|疾患|医療|臨床|治療|薬理|解剖|QB).*(?:カード|短答|一問一答)/i,'create-medical-recall-cards']
]
export async function resolve({state,required=[],allowTypeSafe=false},c=catalog(),judge=decide){
 assert(typeof state==='string'&&state.trim()&&Array.isArray(required))
 const ids=c.skills.map(x=>x.frontmatter.name)
 const picked=new Set(required)
 for(const [re,names] of rules)if(re.test(state))for(const n of names.split(' '))picked.add(n)
 // A generic judgment must not activate unattended work.
 if(requestsUnattended(state)){
  picked.add('advance-while-asleep')
  picked.add('report-progress-honestly')
 }
 const questions=Object.fromEntries(c.skills.map(({frontmatter:f},i)=>['s'+i,{type:'noul',instructions:'依頼が次の対象作業を具体的に含む。単なる挨拶・無関係・言及のみ・明示的に否定された場合は偽。'+f.description}]))
 let mode='local',retryAfterMs
 if(allowTypeSafe===true){
  try{
   const a=await judge({state,questions})
   const inferred=[]
   for(const [i,n] of ids.entries()){
    const p=a['s'+i]?.noul
    assert(Number.isFinite(p)&&p>=0&&p<=1)
    if(p>=0.65 && n!=='advance-while-asleep')inferred.push(n)
   }
   for(const name of inferred)picked.add(name)
   mode='jev'
  }catch(error){
   mode='fallback'
   if(Number.isSafeInteger(error?.retryAfterMs)&&error.retryAfterMs>0)retryAfterMs=error.retryAfterMs
  }
 }
 const matches=[...picked].map(name=>{
  const uri='skill://'+name+'/SKILL.md'
  assert(ids.includes(name)&&c.files.has(uri))
  return {name,uri,text:c.files.get(uri)}
 })
 return {revision:c.revision,mode,retryAfterMs,matches,candidates:c.skills.filter(x=>!picked.has(x.frontmatter.name)).map(x=>x.frontmatter)}
}
