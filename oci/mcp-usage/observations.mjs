import {appendFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'

export const dir = join(homedir(), '.local/state/mcp-usage')
export const day = t => new Date(t + 9*3600e3).toISOString().slice(0,10)
const topics = {
  automation:/定期|自動化|バッチ|タイマー|cron/i,
  config:/設定|構成|環境変数|config/i,
  tool:/MCP|ツール|API/i,
  test:/テスト|検証|再発|回帰|test/i,
  skill:/手順|スキル|skill/i,
  release:/配備|反映|リリース|デプロイ|deploy/i,
  implementation:/実装|修正|開発|コード/,
  investigation:/調査|分析|確認|解析/,
}

// Only controlled labels and names resolved against the local catalog cross this boundary.
export function observation(method, args, result, t=Date.now()) {
  if (method === 'skills_resolve') {
    const {state} = args
    return {t, phase:result.phase, mode:result.mode,
      topics:Object.keys(topics).filter(k=>topics[k].test(state)),
      rework:/出戻り|やり直し|再発|再修正|差し戻し|手戻り|再対応|rework/i.test(state),
      selected:result.matches.map(m=>m.name), inferred:result.inferred}
  }
  if (['skills_read','skills/get','resources/read','skills_read_resource'].includes(method)) {
    const name = /^skill:\/\/([a-z0-9-]+)\//.exec(args.uri)?.[1]
    if (name) return {t,read:name}
  }
}

export function record(method,args,result) {
  try {
    const event = observation(method,args,result)
    if (!event) return
    mkdirSync(dir,{recursive:true,mode:0o700})
    appendFileSync(join(dir,day(event.t)+'.jsonl'),JSON.stringify(event)+'\n',{mode:0o600})
  } catch { /* Telemetry must never fail an MCP request. */ }
}

export function history(cut, base=dir) {
  const events=[]
  let invalid=0
  for (const file of readdirSync(base)) {
    if (!/^\d{4}-\d\d-\d\d\.jsonl$/.test(file)) continue
    const path=join(base,file)
    if (file.slice(0,10)<day(cut)) { unlinkSync(path); continue }
    for (const line of readFileSync(path,'utf8').split('\n')) {
      if (!line) continue
      try {
        const e=JSON.parse(line)
        if (e.t>=cut) events.push(e)
      } catch { invalid++ }
    }
  }
  return {events,invalid}
}
