import {checkCatalog,resolve} from './skills.mjs'
import assert from 'node:assert/strict'
const c=checkCatalog(process.argv[2])
const cases=[
 ['Codex Desktopで新たにプロジェクトを作り、実装に入ってください','reach agent-harness'],
 ['Macの画面がロック中','reach agent-harness'],
 ['CGSSessionScreenIsLocked=true','reach agent-harness'],
 ['wake mac','reach agent-harness'],
 ['display asleep','reach agent-harness'],

 ['開発の進捗報告','report-progress-honestly'],
 ['就寝中に作業を進めて','advance-while-asleep'],
 ['コードの実装とテスト、mainへpush','write-code-with-intent deliver-repo-work-reliably'],
 ['iOSのUI改善・敵対的レビュー・main反映の計画のみ','decision-summary adversarial-review apple-design-review git-workflow-by-stage'],
 ['医学教材から短答カードを作る','create-medical-recall-cards'],
 ['修正してmainに反映','git-workflow-by-stage research-before-implementation no-backup-under-git'],
 ['既存の処理を高速化して','research-before-implementation'],
 ['そのままpushして','git-workflow-by-stage'],
 ['これマージして','git-workflow-by-stage'],
 ['UIを改善して','apple-design-review research-before-implementation'],
 ['敵対的レビューして','adversarial-review'],
 ['この病気の治療をカードにして','create-medical-recall-cards'],
 ['Vimプラグインを実装して','vim-plugin-design git-workflow-by-stage'],
 ['OCIにデプロイ','reach'],
 ['さっきの続き、前段はGitのマージ','git-workflow-by-stage'],
 ['もうちょっと軽くして。対象はアプリの処理','research-before-implementation'],
 ['定期ジョブの失敗をIssue化して','job-failures'],
 ['Macに常駐サービスを入れて','machine-config'],
 ['新しいスキルを登録','publish-skill'],
 ['作業済みのRexセッションを消して','rex-cleanup'],
 ['やり直し。手順の失敗をスキルに反映して','self-improve'],
 ['使われていないスキルを調べる','skill-review'],
 ['移行案を比較し判断材料をまとめて','decision-summary'],
 ['当初の目的が達成されるまで後片付けも進めて','follow-through-on-intent'],
 ['管理画面への直リンクを付けて','one-tap-links'],
 ['原因の裏付けを調べて説明して','verify-before-explaining'],
 ['MotionScriptで動画をレンダリング','motionscript'],
 ['複数エージェントの引き継ぎを確認','agent-harness'],
 ['音楽タグをMusicBrainzと照合して','beets'],
 ['cf CLIでDNSを調べる','cloudflare-cf'],
 ['OCIで初めてCLIを起動して動作確認','host-cli-first-run'],
 ['MCPポータルにサーバーを追加して','mcp-portal'],
 ['npm依存の追加前に安全性を確認','mekiki-gate'],
 ['Rexでタブを開く','rex'],
 ['Hue電球を確認して','home'],
 ['cronのエラーを記録','job-failures'],['Webコンソールを開けるように案内して','one-tap-links'],['beetsでアルバム情報を直す','beets'],['コマンドの初回設定をお願い','host-cli-first-run'],
 ['ありがとう',''],['1+1は？','']]
let misses=0,extra=0
for(const [state,want] of cases){
 // Pace live requests so this evaluator does not generate a burst.
 await new Promise(done=>setTimeout(done,1200))
 const start=Date.now()
 let a=await resolve({state,allowTypeSafe:true},c)
 // Only the offline driver can wait beyond the interactive RPC deadline.
 for(let i=0;i<3 && a.mode==='fallback' && a.retryAfterMs>0 && a.retryAfterMs<=60000;i++){
  console.log('fallback; retry after',a.retryAfterMs,'ms')
  await new Promise(done=>setTimeout(done,a.retryAfterMs+250))
  a=await resolve({state,allowTypeSafe:true},c)
 }
 const got=a.matches.map(x=>x.name)
 if(!want.includes('advance-while-asleep'))assert(!got.includes('advance-while-asleep'))
 const missing=want.split(' ').filter(x=>x&&!got.includes(x))
 misses+=missing.length
 if(!want)extra+=got.length
 console.log(a.mode,Date.now()-start,state,missing.length?missing:'ok',want?got.length:got)
 assert.equal(a.mode,'jev')
}
assert.equal(misses+extra,0)
