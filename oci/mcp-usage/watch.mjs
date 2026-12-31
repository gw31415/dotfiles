// Code Mode の使い分けの週 1 回の判定と知らせ。usage.mjs watch が使う。
// 定期実行はイベントハブの schedules (cloudflare/event-hub/src/config.ts の mcp-code-mode) が出し、
// GPT の受け手が道具 mcp_usage_watch (oci/glm-hub/tools.ts) で呼ぶ。
import {execFileSync} from 'node:child_process'

const REPO='gw31415/dotfiles'
export const TITLE='定期ジョブの失敗: mcp-usage / Code Mode の使い分け'
const MAX_PAIRS=10, MAX_LONE=0.3, CALM_WEEKS=4

const over=r=>r.direct.parallelPairs>MAX_PAIRS || r.codemode.loneCalls>r.codemode.executes*MAX_LONE
const jst=t=>new Date(Date.parse(t)+9*3600e3).toISOString().slice(0,10)

/** weeks は usage.mjs の report を新しい週から並べたもの。lines が空なら知らせることは無い。 */
export function judge(weeks,since) {
  const [r]=weeks, lines=[]
  const week=`${jst(r.period.from)}〜${jst(r.period.to)}`
  if(r.period.stale) lines.push(`ログの収集が止まっている (最後は ${r.period.collectedAt})。OCI の dev.mise.mcp-usage-timer を見る`)
  if(r.unknown.calls) lines.push(`直接と Codemode のどちらか分からない番号の呼び出しが ${r.unknown.calls} 件ある (コネクタをつなぎ直すと番号が変わる)。`+
    'oci/mcp-usage/README.md の「番号を覚え直す」を Claude の会話で 1 回する')
  const notable=over(r)
  const {executes,loneCalls}=r.codemode, {parallelPairs}=r.direct
  if(notable) lines.push(`${week} は使い分けのずれが目立つ (数は目安)。1 回だけの Code Mode は execute ${executes} 回のうち ${loneCalls} 回 (目安は 3 割以内)、`+
    `直接の道具の並行呼び出しは ${parallelPairs} 組 (目安は ${MAX_PAIRS} 組以内)`)
  // 数えられなかった週と、1 度も使っていない週は「できていた」に入れない。
  const calm=weeks.map(w=>Date.parse(w.period.from)>since && !w.unknown.calls && w.direct.calls+w.codemode.calls>0 && !over(w))
  if(!lines.length && calm.length>=CALM_WEEKS && calm.every(Boolean))
    lines.push(`${CALM_WEEKS} 週続けて使い分けができていた。見張りを止めてよい: cloudflare/event-hub/src/config.ts の schedules から mcp-code-mode を消してデプロイし、このイシューを閉じる`)
  return {week,notable,lines,direct:r.direct,codemode:r.codemode,unknown:r.unknown,calm}
}

function findOpenIssue(gh) {
  const size=100
  for(let page=1;;page++) {
    const issues=JSON.parse(gh('api',`repos/${REPO}/issues?labels=job-failure&state=open&per_page=${size}&page=${page}`))
    const match=issues.find(i=>i.title===TITLE && !i.pull_request)
    if(match || issues.length<size) return match
  }
}

/** lines があればイシューを開くか書き足し、無ければ開いているものを閉じる。dotfiles は public なので数だけを書く。 */
export function notify(lines,{branch,notable,today=jst(new Date().toISOString()),gh=(...args)=>execFileSync('gh',args,{encoding:'utf8',timeout:60e3})}={}) {
  const open=findOpenIssue(gh)
  if(!lines.length) {
    if(!open) return 'なし'
    gh('issue','close','-R',REPO,String(open.number),'--comment',`${today} の見張りでは目立たなかった。`)
    return `閉じた ${open.html_url}`
  }
  const stamp=`(usage.mjs watch、${today})`
  const text=['- '+lines.join('\n- '),
    ...(notable && branch ? [`スキルの直しの案があれば OCI の ~/ghq/github.com/${REPO} の枝 \`${branch}\` にある。指定した SKILL.md 1 件の変更は検査後に受け手が main に自動反映する。`] : []),
    stamp].join('\n\n')
  if(!open) return '開いた '+gh('issue','create','-R',REPO,'--label','job-failure','--title',TITLE,'--body',
    'Amas MCP の呼び出しが「1 回だけなら直接、2 回以上なら Code Mode の execute 1 回」になっているかの週 1 回の見張り (oci/mcp-usage)。\n\n'+text).trim()
  // 受け手の再試行で同じ日に 2 度呼ばれても 1 度だけ書く。
  const seen=JSON.parse(gh('issue','view','-R',REPO,String(open.number),'--json','body,comments'))
  if([seen.body,...seen.comments.map(c=>c.body)].some(b=>b.includes(stamp))) return `知らせ済み ${open.html_url}`
  gh('issue','comment','-R',REPO,String(open.number),'--body',text)
  return `書き足した ${open.html_url}`
}
