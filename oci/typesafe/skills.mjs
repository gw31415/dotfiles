import {readFileSync,existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {parse} from 'yaml'
import {decide} from './jev.mjs'
import assert from 'node:assert/strict'
const git=(...args)=>execFileSync('git',args,{cwd:new URL('../../',import.meta.url),encoding:'utf8'})
// 作業中のファイルや秘密を配信せず一つのコミットに揃える。
export const headRevision=()=>git('rev-parse','HEAD').trim()

// Standalone checks use repository skills unless given a pinned JSON snapshot.
export function checkCatalog(snapshot){
 return catalog(snapshot===undefined?{revision:headRevision(),official:{skills:{}}}:JSON.parse(snapshot))
}

export function catalog({revision,official}){
 assert(/^[a-f0-9]{40}$/.test(revision))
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
 // Only the selected Markdown files, verified as one complete skill.
 for(const [name,{plugin,version,files:hashes}] of Object.entries(official.skills)){
  const dir=join(homedir(),'.claude/plugins/cache/claude-plugins-official',plugin,version,'skills',name)
  if(!existsSync(dir))continue
  const uri='skill://'+name+'/SKILL.md'
  const pending=new Map(),resources=[]
  try{
   for(const [rel,hash] of Object.entries(hashes)){
    assert(/^[\w/-]+\.md$/.test(rel))
    const data=readFileSync(join(dir,rel))
    assert.equal(createHash('sha256').update(data).digest('hex'),hash)
    const key='skill://'+name+'/'+rel
    pending.set(key,data.toString('utf8'))
    resources.push({uri:key,digest:'sha256:'+hash,size:data.length})
   }
   const frontmatter=parse(pending.get(uri).split(/^---\s*$/m)[1])
   assert(frontmatter.name===name && frontmatter.description && !entries.has(name))
   entries.set(name,{uri,frontmatter,resources})
   for(const [key,text] of pending)files.set(key,text)
  }catch{console.error('Unavailable official skill:',name)}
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
 if(/てはいけない|てはならない|しちゃだめ|しちゃダメ|するな|しないこと/.test(state)||passive.test(state)||stop.test(state)||!sleepRequest.test(state))return false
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
 [/スキル(?:化|.*(?:追加|登録|作成|移行|更新|統合|一元化|一本化|保存|にして|にする|を作って))/,'publish-skill'],
 [/MCP.*(ポータル|portal)/i,'mcp-portal'],
 [/Hue|エアコン|シーリングライト/i,'home'],
 [/MotionScript/i,'motionscript'],
 [/push|git\b|コミット|マージ|リベース|ブランチ|プッシュ|\bpr\b|mainに/i,'git-workflow-by-stage'],
 [/改善/i,'git-workflow-by-stage no-backup-under-git research-before-implementation'],
 [/実装|修正|改修|直して|高速化|リファクタ|バグ|不具合|機能(?:を)?追加|コード(?:の|を)?変更|fix |implement|optimi[sz]e/i,'git-workflow-by-stage no-backup-under-git research-before-implementation write-code-with-intent deliver-repo-work-reliably'],
 [/vim/i,'vim-plugin-design'],
 [/敵対的|adversarial/i,'adversarial-review'],
 [/\bUI\b|UI改善|画面設計|デザイン|(?:iOS|SwiftUI|iPadOS).*画面/i,'apple-design-review'],
 [/Codex\s*(?:Desktop|デスクトップ)|wake[- ]?mac|mac-rex|mac-chrome|CGSSessionScreenIsLocked|screen is locked|display asleep|(?:Mac(?:OS)?|マック).{0,24}(?:画面|操作|ロック|スリープ|起床|GUI|Desktop|デスクトップ|起こ)/i,'reach agent-harness'],
 [/デプロイ|OCI|Raspberry|Macに/i,'reach machine-config'],
 [/カード作成|暗記カード|医学カード|(?:病気|医学|医師国|国試|疾患|医療|臨床|治療|薬理|解剖|QB).*(?:カード|短答|一問一答)/i,'create-medical-recall-cards']
]
// Each label is evaluated independently of required names and local rules.
// Public, generic descriptions only. Never forward catalog frontmatter.
const criteria={
 'vim-plugin-design':'Vimプラグインの設計または改修',
 'job-failures':'定期ジョブの実行失敗を調査・記録する',
 'machine-config':'マシンの永続的な設定や常駐サービスを変更する',
 'publish-skill':'共有手順を作成・更新・公開または移行する',
 'reach':'サーバー接続',
 'rex-cleanup':'作業用のリモートセッションを終了し片付ける',
 'self-improve':'指摘された誤りの再発防止を共有手順に反映する',
 'skill-review':'スキルの使用状況、重複や適用漏れを監査する',
 'create-medical-recall-cards':'医学教材から短答の復習問題を作成・点検する',
 'one-tap-links':'ユーザーに外部ページでの操作を頼むための直リンクを用意する',
 'motionscript':'プログラムで動画やアニメーションを制作する',
 'agent-harness':'複数担当の調整',
 'beets':'音声ファイルのタグ',
 'cloudflare-cf':'クラウドのエッジサービスを専用CLIで操作する',
 'host-cli-first-run':'リモート環境で初めてコマンドを実行する',
 'mcp-portal':'MCPのポータルや上流サーバーの接続設定、認証状態を管理する',
 'mekiki-gate':'パッケージ導入・依存追加前に実在と安全性を点検する',
 'rex':'リモート端末セッションのタブ・入出力を管理する',
 'home':'室内の照明や家電の状態を確認または操作する',
 'beets':'処理対象が音楽ファイルの曲名・アルバム情報・タグや音楽メタデータの照合や編集。',
 'reach':'サーバーや端末への接続方法、実行場所、到達不能の調査。一般的な開発は偽。',
 'agent-harness':'複数エージェントでの協調・並行作業やセッションの管理を明示。単独の自律進行は偽。',
 'apple-design-review':'Apple系のUIや画面改善を計画、設計、評価する場合。計画も対象。',
 'adversarial-review':'敵対的レビュー・独立した粗探しを行う、またはレビュー手順を計画する。',
 'git-workflow-by-stage':'Git操作、mainへの反映方法やブランチ運用を計画・実行する。',
 'decision-summary':'方針・選択肢を比較する相談や計画の整理。単純な作業とレビューのみは除く。',
 'report-progress-honestly':'進捗を報告するか、調査・計画・開発・操作・作成など実作業を完了報告する。挨拶や短い創作は除く。',
 'follow-through-on-intent':'継続、引継ぎ、就寝中の続行、未達の目的の追跡が明示された作業。',
 'verify-before-explaining':'状況や原因の調査、監査、観測した事実の説明。単なる計画や実装のみは除く。',
 'advance-while-asleep':'就寝中・不在中に続行してという明示的依頼だけ。通常作業は偽。',
 'write-code-with-intent':'今コードやテストの作成・修正・レビューをする。将来の実装計画だけなら偽。',
 'deliver-repo-work-reliably':'今回リポジトリで実装、保存、push、引き継ぎをする。計画だけなら偽。',
 'no-backup-under-git':'今Git管理ファイルを変更または削除する。計画やpushだけなら偽。',
 'research-before-implementation':'これから実装修正に着手する。計画の作成だけなら偽。'
}
const later=new Set(['research-before-implementation','no-backup-under-git','write-code-with-intent','deliver-repo-work-reliably'])
export function phaseFor(state){
 if(/(?:だけでなく|に限らず).{0,24}実装(?:も|まで|して|する)(?!はいけない|はならない)/.test(state))return 'current'
 if(/計画のみ|計画だけ|調査と計画|plan(?:ning)? only/i.test(state) && /将来|後日|次回|検討|禁止|してはいけない|しないで|実装しない|do not/i.test(state))return 'plan'
 if(/だけでなく|に限らず|実装(?:まで|も|して)|変更して|実行して|then implement/i.test(state))return 'current'
 return /計画のみ|計画だけ|計画に限定|調査と計画|plan(?:ning)? only/i.test(state)?'plan':'current'
}
export async function resolve({state,required=[],allowTypeSafe=false},c,judge=decide){
 assert(typeof state==='string'&&state.trim()&&Array.isArray(required))
 const ids=c.skills.map(x=>x.frontmatter.name)
 const phase=phaseFor(state), sources=new Map(),deferred=[]
 function add(name,source){
  assert(ids.includes(name))
  if(!sources.has(name))sources.set(name,new Set())
  sources.get(name).add(source)
 }
 for(const n of required)add(n,'required')
 if(ids.includes('build-mcp-server') && /build-mcp-server|MCP(?:サーバー?| server).{0,20}(?:構築|設計|開発|作成|実装)|(?:create|build|design).{0,15}mcp server/i.test(state))add('build-mcp-server','rule')
 if(ids.includes('playground') && /playground|プレイグラウンド|(?:操作可能|操作できる|インタラクティブ|対話型).{0,10}HTML|interactive HTML/i.test(state))add('playground','rule')
 const skipAdvice=/緊急|至急|急いで|(?:検索|提案|おすすめ|外部通信)(?:は|を)?(?:不要|禁止|なし|しない)|no suggestions|offline/i.test(state)
 const opportunity=/繰り返[しす]|反復作業|毎回手|手作業|手戻り|出戻り|再発|手順不足|スキルがない|自動化したい|repetitive|manual workflow|MCP(?:サーバー?|アプリ| server| app).{0,18}(?:開発|作成|実装|構築)|(?:build|create).{0,12}mcp (?:server|app)|MCPB|フロントエンド|frontend design|ランディングページ|Cardputer|M5Stack/i.test(state)
 if(!skipAdvice && opportunity && ids.includes('marketplace-advisor'))add('marketplace-advisor','rule')
 // Local literal triggers keep new procedures usable without sharing descriptions.
 for(const {frontmatter:f,uri} of c.skills){
  if(skipAdvice && f.name==='marketplace-advisor')continue
  const terms=c.files.get(uri)?.match(/^<!-- mcp-triggers: (.+) -->$/m)?.[1]
  if(typeof terms==='string' && terms.split('|').slice(0,8).some(t=>t.trim().length>=4 && state.toLowerCase().includes(t.trim().toLowerCase())))add(f.name,'rule')
 }
 for(const [re,names] of rules)if(re.test(state))for(const n of names.split(' '))add(n,'rule')
 if(requestsUnattended(state)){
  for(const n of ['advance-while-asleep','report-progress-honestly','follow-through-on-intent'])add(n,'rule')
 }
 if(/停滞|原因調査|監査|状態を報告/.test(state))add('verify-before-explaining','rule')
 if(/コードレビュー/.test(state))add('write-code-with-intent','rule')
 if(/方針相談|計画のみ|計画だけ|比較.*判断/.test(state))add('decision-summary','rule')
 if([...sources.keys()].some(n=>n!=='advance-while-asleep'))add('report-progress-honestly','rule')
 const questions=Object.fromEntries(c.skills.flatMap(({frontmatter:f},i)=>
  Object.hasOwn(criteria,f.name) ? [['s'+i,{type:'noul',instructions:'現在の依頼にこの手順が必要なら真。無関係、否定、言及のみは偽。'+criteria[f.name]}]] : []))
 let mode='local',retryAfterMs
 const inferred=[]
 if(allowTypeSafe===true){
  try{
   const a=await judge({state,questions})
   const values=ids.map((_,i)=>Object.hasOwn(questions,'s'+i)?a['s'+i]?.noul:0)
   assert(values.every(p=>Number.isFinite(p)&&p>=0&&p<=1))
   for(const [i,n] of ids.entries())if(values[i]>=0.65){
    inferred.push(n)
    if(n!=='advance-while-asleep'||requestsUnattended(state))add(n,'jev')
   }
   mode='jev'
  }catch(error){
   mode='fallback'
   if(Number.isSafeInteger(error?.retryAfterMs)&&error.retryAfterMs>0)retryAfterMs=error.retryAfterMs
  }
 }
 if(mode==='jev'&&sources.size&&!sources.has('report-progress-honestly')&&
    [...sources.keys()].some(n=>n!=='advance-while-asleep'))add('report-progress-honestly','dependency')
 // Git-managed edits need the same delivery checks even when inferred semantically.
 if(sources.has('no-backup-under-git')&&sources.has('write-code-with-intent')&&phase!=='plan'){
  for(const n of ['git-workflow-by-stage','deliver-repo-work-reliably'])if(!sources.has(n))add(n,'dependency')
 }
 const matches=[]
 for(const [name,why] of sources){
  const uri='skill://'+name+'/SKILL.md'
  assert(c.files.has(uri))
  const meta={name,uri,sources:[...why]}
  if(name==='advance-while-asleep'&&!requestsUnattended(state))deferred.push({...meta,reason:'requires explicit continuation'})
  else if(phase==='plan'&&later.has(name))deferred.push({...meta,reason:'implementation'})
  else matches.push({...meta,text:c.files.get(uri)})
 }
 return {revision:c.revision,mode,phase,retryAfterMs,inferred,deferred,matches,candidates:c.skills.filter(x=>!sources.has(x.frontmatter.name)).map(x=>x.frontmatter)}
}
