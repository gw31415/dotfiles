import {test} from 'node:test'
import assert from 'node:assert/strict'
import {resolve,catalog,headRevision} from './skills.mjs'
import {run} from './rpc.mjs'
import {work} from './worker.mjs'
import {usage,requestDecision} from './jev.mjs'
const c=catalog({revision:headRevision(),official:{skills:{}}})
test('原本とリソースは同じ版に限定',async()=>{
 assert(c.skills.some(s=>s.frontmatter.name==='git-workflow-by-stage'))
 for(const s of c.skills)for(const r of s.resources)assert.equal(Buffer.byteLength(c.files.get(r.uri)),r.size)
 await assert.rejects(run('resources/read',{uri:'skill://dev/../../etc/passwd'},()=>c))
})
test('障害でも必須手順と候補を返し未承認では外部送信しない',async()=>{
 let calls=0
 for(const allowTypeSafe of [true,false]){
 const r=await resolve({state:'実装して',allowTypeSafe,required:['adversarial-review']},c,()=>{calls++;throw Error()})
 assert.deepEqual(r.matches.map(m=>m.name).sort(),[
  'adversarial-review','deliver-repo-work-reliably','git-workflow-by-stage',
  'no-backup-under-git','report-progress-honestly','research-before-implementation','write-code-with-intent'
 ])
 assert.equal(r.candidates.length,c.skills.length-r.matches.length)
 assert.equal(r.mode,allowTypeSafe?'fallback':'local')
 }
 assert.equal(calls,1)
})
test('判断以外を取得せず同意がないと送信しない',async()=>{
 let calls=0
 for(const allowTypeSafe of [true,false]){
 const call=async(name,a)=>{
 if(name==='tasks_claim'){
 assert.deepEqual(a.capabilities,['typed-decision'])
 return {task:{requestId:'a',body:JSON.stringify({allowTypeSafe,questions:{x:{type:'noul'}}})}}
 }
 assert.equal(name,'tasks_finish')
 assert.equal(a.requestId,'a')
 assert.equal(a.result,allowTypeSafe?'done':'failed')
 return {accepted:true}
 }
 await work(call,()=>{calls++;return {x:{noul:.9}}})
 }
 assert.equal(calls,1)
})
test('履歴がない場合の料金は不明',async()=>assert.equal((await usage(Date.now(),'/dev/null/missing')).cost.tokens,null))
test('共有手順を必須指定なしで取得できる',async()=>{
 for(const [state,want] of [
  ['開発の進捗報告','report-progress-honestly'],
  ['就寝中に作業を進める','advance-while-asleep report-progress-honestly'],
  ['医学教材から短答の復習カードを作る','create-medical-recall-cards'],
  ['コードの実装とテスト、mainへpush','write-code-with-intent deliver-repo-work-reliably'],
  ['iOSアプリのUI改善と敵対的レビュー、GitHub mainへの反映の計画のみ',
   'apple-design-review adversarial-review decision-summary git-workflow-by-stage report-progress-honestly']
 ]){
  const {matches}=await resolve({state},c)
  for(const name of want.split(' '))assert(matches.some(m=>m.name===name),name)
  assert.equal(new Set(matches.map(m=>m.uri)).size,matches.length)
 }
})
test('誤判定・応答欠落で無人進行や部分判定を採用しない',async()=>{
 const high=()=>Object.fromEntries(c.skills.map((_,i)=>['s'+i,{noul:1}]))
 for(const state of ['実装','就寝中の自律進行の説明だけ','就寝中に進める依頼文を翻訳']){
  const r=await resolve({state,allowTypeSafe:true},c,high)
  assert.equal(r.mode,'jev')
  assert(!r.matches.some(m=>m.name==='advance-while-asleep'))
 }
 const r=await resolve({state:'進捗報告',allowTypeSafe:true},c,()=>({s0:{noul:1},s1:{noul:null}}))
 assert.equal(r.mode,'fallback')
 assert.deepEqual(r.matches.map(m=>m.name),['report-progress-honestly'])
})
test('一覧・本文・付属資料の版と内容を照合できる',async()=>{
 const list=await run('skills_list',{},()=>c)
 assert.equal(list.revision,c.revision)
 for(const uri of ['skill://write-code-with-intent/SKILL.md','skill://write-code-with-intent/references/sources.md']){
  const r=await run(uri.endsWith('SKILL.md')?'skills_read':'skills_read_resource',{uri},()=>c)
  assert.equal(r.revision,list.revision)
  assert.deepEqual(r.contents,[{uri,text:c.files.get(uri)}])
 }
})
test('一時的な過負荷のみ上限付きで再試行する',async()=>{
 const delays=[]
 const statuses=[529,503,200]
 const r=await requestDecision(async()=>new Response('',{status:statuses.shift()}),ms=>delays.push(ms))
 assert.equal(r.status,200)
 assert.deepEqual(delays,[500,1000])
 for(const [status,count] of [[401,1],[403,1],[429,1],[529,3],[0,1]]){
  let calls=0
  await assert.rejects(requestDecision(async()=>{
   calls++
   if(!status)throw Error('timeout')
   return new Response('',{status})
  },()=>{}))
  assert.equal(calls,count)
 }
})
test('就寝中の作業の否定と報告だけの否定を区別する',async()=>{
 for(const [state,want] of [
  ['就寝中は作業を続けないで',false],['寝ている間の自律進行とは？',false],
  ['就寝中に作業を進めて。途中報告は不要',true],['就寝中の作業は進めず待つ',false],
  ['就寝中の続行をやめて',false],['就寝中は作業を進めてほしくない',false]
 ])assert.equal((await resolve({state},c)).matches.some(m=>m.name==='advance-while-asleep'),want,state)
})
test('対話の制限時間を超える再試行は呼び出し側に通知する',async()=>{
 const r=await resolve({state:'進捗報告',allowTypeSafe:true},c,()=>requestDecision(async()=>new Response('',{status:529,headers:{'retry-after':'11'}})))
 assert.equal(r.mode,'fallback')
 assert.equal(r.retryAfterMs,11000)
 assert(r.matches.some(m=>m.name==='report-progress-honestly'))
})
test('明示された実行と説明要求を別扱いにする',async()=>{
 for(const state of ['就寝中に作業を進めて。説明は不要','寝ている間にテストを実行して']){
  assert((await resolve({state},c)).matches.some(m=>m.name==='advance-while-asleep'))
 }
 const r=await resolve({state:'リポジトリのバグ修正'},c)
 for(const name of ['write-code-with-intent','deliver-repo-work-reliably'])assert(r.matches.some(m=>m.name===name))
})
test('後続の要約依頼を無人進行の否定と取り違えない',async()=>{
 const r=await resolve({state:'就寝中に作業を続けて。朝に結果を要約して'},c)
 assert(r.matches.some(m=>m.name==='advance-while-asleep'))
 const change=await resolve({state:'リポジトリに機能追加'},c)
 for(const name of ['write-code-with-intent','deliver-repo-work-reliably'])assert(change.matches.some(m=>m.name===name))
})
test('進行と通知の指示・自然な依頼文の回帰',async()=>{
 for(const [state,name] of [
  ['就寝中に作業を続けて。途中報告はやめて','advance-while-asleep'],
  ['就寝中に作業を続けて、朝に結果を要約して','advance-while-asleep'],
  ['コードを修正して','write-code-with-intent'],
  ['コードを修正して','deliver-repo-work-reliably'],
  ['医師国家試験の解説から復習カードを作って','create-medical-recall-cards']
 ])assert((await resolve({state},c)).matches.some(m=>m.name===name),state)
})
test('応答までに期限を消費した場合は待たずに再試行時刻を伝える',async()=>{
 await assert.rejects(requestDecision(
  async()=>new Response('',{status:529,headers:{'retry-after':'2'}}),
  ()=>assert.fail('must not wait past deadline'),()=>1500
 ),{retryAfterMs:2000})
})
test('部分制限で依頼全体を落とさず、明示の取り消しを優先',async()=>{
 for(const [state,want] of [
  ['就寝中は作業を続けて。公開作業は禁止',true],
  ['就寝中の自律進行をお願い',true],
  ['就寝中は作業を続けてはいけない',false],
  ['就寝中に作業してはいけない',false],
  ['就寝中は作業を続けて。やっぱり中止',false]
 ])assert.equal((await resolve({state},c)).matches.some(m=>m.name==='advance-while-asleep'),want,state)
})
test('待ち時間の指定がない過負荷はバックオフ秒数を使う',async()=>{
 await assert.rejects(requestDecision(
  async()=>new Response('',{status:529}),()=>assert.fail('must not wait'),()=>400
 ),{retryAfterMs:500})
})
test('通常作業の提案は反復や適合する用途に限り急ぎと辞退を尊重する',async()=>{
 for(const [state,expected] of [['MCPサーバーを実装',true],['手作業の繰り返し',true],['フロントエンドの制作',true],['至急、再発に対応',false],['提案不要、MCPサーバーを構築',false],['進捗報告',false]]){
  const r=await resolve({state},c)
  assert.equal(r.matches.some(m=>m.name==='marketplace-advisor'),expected,state)
 }
})

test('スキル化の依頼では外部判定なしでも共有手順を選ぶ',async()=>{
 for(const state of ['今回の方法をスキル化してください','スキルにして','スキルを保存して','スキルをOCIに一本化']){
  const r=await resolve({state,allowTypeSafe:false,required:[]},c)
  assert(r.matches.some(m=>m.name==='publish-skill'),state)
 }
})
