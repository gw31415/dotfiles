import {history} from './observations.mjs'
import {review} from './review.mjs'
import {judge,notify} from './watch.mjs'
process.umask(0o077)
// MCP サーバーポータル (mcp.amas.dev) の呼び出しログを手元に溜め、Claude の呼び出しが
// 「1 回だけなら直接 (Amas mcp)、2 回以上なら Code Mode の execute 1 回 (Amas MCP Codemode)」に
// なっているかを数える。週 1 回の見張り (イベントハブの定期実行 mcp-code-mode を受けた GPT) が watch で読む。
//
//   node usage.mjs collect          新しいログを読んで溜める (timer が 1 時間ごとに動かす)
//   node usage.mjs watch [--dry] [--branch 枝]
//                                   直近 4 週を判定して JSON を出し、dotfiles のイシューで知らせる (watch.mjs)。
//                                   --dry は知らせずに判定だけ
//   node usage.mjs mark             今の時刻 (ms) を出す。番号を覚え直すとき Code Mode の execute の 1 回目に呼ぶ
//   node usage.mjs report [日数] [--mark ms]
//                                   溜めたログから要約の JSON を出す (既定 7 日)。--mark を渡すと、
//                                   その時刻に終わった claude-code の rex_exec を Codemode の番号として覚える
//
// ログの API はダッシュボードが使う非公開のもの (GET .../access/ai-controls/mcp/logs)。新しい順、
// per_page は 50 まで、日付では絞れない。ChatGPT (clientName が openai-mcp…) の呼び出しが
// 1 日に数千行あるので、週 1 回まとめて読むと API の呼び出しが数百回になり、見張りの 1 回の
// 呼び出しに収まらない。それで 1 時間ごとに差分だけ読み、ChatGPT の日別件数に加えて分析用の呼び出しも残す。
// 認証は cf のログイン (cf auth login) をそのまま使う。トークンは足さない。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), ".local/state/mcp-usage");
const rowsFile = join(dir, "rows.json");
const kindsFile = join(dir, "sessions.json"); // session_id の頭 8 文字 → "direct" | "codemode"
const keepDays = 35;
const die = (m) => { console.error(m); process.exit(1); };

// cf を 1 回呼ぶと、切れかけた OAuth トークンを取り直して config に書く。その値を使う。
function auth() {
  const out = execFileSync("cf", ["accounts", "list"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const acct = JSON.parse(out.slice(out.indexOf("["))).find((a) => a.name === "gw31415")?.id
    ?? die("cf でアカウント gw31415 が見えない (cf auth login が要る)");
  const cfg = JSON.parse(readFileSync(join(homedir(), ".config/cloudflare/config/default.json"), "utf8"));
  return { acct, token: cfg.oauth_token };
}

async function page(a, p) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${a.acct}/access/ai-controls/mcp/logs?per_page=50&page=${p}`;
  for (let i = 0; ; i++) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${a.token}` } });
    if (r.ok) return (await r.json()).result;
    if (i < 3 && (r.status === 429 || r.status >= 500)) { await new Promise((s) => setTimeout(s, 5000 * (i + 1))); continue; }
    die(`logs page ${p}: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
  }
}

const load = () => existsSync(rowsFile) ? JSON.parse(readFileSync(rowsFile, "utf8")) : { rows: [], others: {}, newest: 0 };
function save(st) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(rowsFile + ".tmp", JSON.stringify(st));
  renameSync(rowsFile + ".tmp", rowsFile);
}
const isOther = (c) => /^openai-mcp/.test(c || "");
const day = (t) => new Date(t + 9 * 3600e3).toISOString().slice(0, 10); // JST の日付

async function collect() {
  const a = auth();
  const st = load();
  const seen = new Set(st.rows.map((r) => r.id));
  const floor = st.newest ? st.newest - 10 * 60e3 : Date.now() - 8 * 86400e3; // 書き込みの遅れぶん 10 分戻る
  st.calls ??= []
  st.seenOther ??= {};
  let p = 1, added = 0, oldest = Infinity;
  for (;; p++) {
    const res = await page(a, p);
    for (const x of res) {
      const t = Number(x.created_at);
      oldest = Math.min(oldest, t);
      if (t < floor || seen.has(x.id) || st.seenOther[x.id]) continue;
      const client = x.metadata?.clientName ?? "";
      if (isOther(client)) {
        st.calls.push({t,d:Number(x.duration)||0,client,server:x.server_id,tool:x.tool_name,status:x.response_status})
        const k = `${day(t)}\t${client}`;
        st.others[k] = (st.others[k] || 0) + 1;
        st.seenOther[x.id] = t;
        continue;
      }
      seen.add(x.id);
      added++;
      st.rows.push({ id: x.id, t, d: Number(x.duration) || 0, server: x.server_id, session: x.session_id, tool: x.tool_name, cap: x.capability_name, status: x.response_status, client, ver: x.metadata?.clientVersion ?? "" });
    }
    if (res.length < 50 || oldest < floor) break;
  }
  const cut = Date.now() - keepDays * 86400e3;
  st.calls = st.calls.filter(r=>r.t>=cut)
  st.rows = st.rows.filter((r) => r.t >= cut).sort((x, y) => x.t - y.t);
  const otherCut = Date.now() - 86400e3; // 重複よけの id は 1 日分だけ
  st.seenOther = Object.fromEntries(Object.entries(st.seenOther).filter(([, t]) => t >= otherCut));
  for (const k of Object.keys(st.others)) if (k.split("\t")[0] < day(cut)) delete st.others[k];
  st.newest = [...st.rows.map(r=>r.t),...Object.values(st.seenOther)].reduce((a,b)=>Math.max(a,b),st.newest||0);
  st.collectedAt = Date.now();
  st.since ??= floor;
  save(st);
  if(st.reviewDay!==day(Date.now())) {
    await batch(st)
    st.reviewDay=day(Date.now())
    save(st)
  }
  console.log(JSON.stringify({ pages: p, added, rows: st.rows.length }));
}

// --- report ---------------------------------------------------------------
// claude.ai のコネクタはそれぞれ session_id を 1 つ持ち、どの会話から呼んでも同じ番号になる
// (ポータルを作り直すか、つなぎ直すまで変わらない)。ログには直接 (Amas mcp) と Codemode を分ける
// 欄も、会話を分ける欄も無い。会話がいくつも同時に動くと呼び出しが混ざるので、呼び出しの間隔で
// 経路を当てることもできない (2026-12 に確かめた)。それで番号と経路の対応は、Claude が Code Mode の
// execute の中で mark → report --mark と呼んで (番号が変わって watch が知らせたとき。手順は README)、その rex_exec の行が載った番号を Codemode として
// 覚える。同じ時期に動いていたもう 1 つの claude-code の番号は直接とみなす。
// created_at は呼び出しが終わったころの時刻なので、始まりは created_at - duration。
const SAME = 300; // ms。直接の道具の始まりがこれ以内に並んだら、1 つの返事で並べて呼んだ候補
const NEXT = 1000; // ms。Codemode で前の終わりから次の始まりまでがこれ以内なら同じ execute の続き
const known = { nms4vU1N: "direct", RFaf37Ao: "codemode", br4jTFg2: "direct", XqJafagG: "codemode" }; // 2026-12 に確かめた分

const loadKinds = () => ({ ...known, ...(existsSync(kindsFile) ? JSON.parse(readFileSync(kindsFile, "utf8")) : {}) });

// until (ms) を渡すと、その時刻までの days 日を数えて返す (snapshot と一緒に使う)。
function report(days, mark, snapshot, until) {
  const st = snapshot ?? load();
  if (!st.rows?.length) die("まだ何も溜まっていない (node usage.mjs collect を先に)");
  const kinds = loadKinds();
  const now = Date.now();
  const from = (until ?? now) - days * 86400e3;
  const cc = st.rows.filter((r) => r.client === "claude-code");
  const sid = (r) => r.session.slice(0, 8);
  const out = { period: {}, learned: null, clients: {}, others: {}, direct: { calls: 0, parallelPairs: 0 }, codemode: { calls: 0, executes: 0, loneCalls: 0 }, unknown: { calls: 0, sessions: [] }, sessions: [] };

  if (mark) {
    const hit = cc.filter((r) => r.tool === "rex_exec" && r.t >= mark && r.t <= mark + 5e3).map(sid);
    const u = [...new Set(hit)];
    out.learned = u.length === 1 ? (kinds[u[0]] = "codemode", u[0]) : `見つからない (${u.length} 件)`;
  }
  // 名前の分からない番号は、同じ時期に動いていた分かっている番号の逆とみなす
  const span = {};
  for (const r of cc) { const s = (span[sid(r)] ??= [r.t, r.t, 0]); s[0] = Math.min(s[0], r.t); s[1] = Math.max(s[1], r.t); s[2]++; }
  for (let pass = 0; pass < 3; pass++)
    for (const [s, [a, b, n]] of Object.entries(span)) {
      if (kinds[s] || n < 3) continue;
      const pair = Object.entries(span).filter(([o, [c, d]]) => o !== s && kinds[o] && c < b && a < d).map(([o]) => kinds[o]);
      if (pair.length && pair.every((k) => k === pair[0])) kinds[s] = pair[0] === "direct" ? "codemode" : "direct";
    }
  const learnt = Object.fromEntries(Object.entries(kinds).filter(([s]) => !(s in known)));
  mkdirSync(dir, { recursive: true });
  // 推した番号も残す。もとになった古い行が期限で消えると推し直せない。
  if (!snapshot || until) writeFileSync(kindsFile, JSON.stringify(learnt));

  // 見張り自身の呼び出し (mark の 1 分前から後) は数えない
  const end = mark ? mark - 60e3 : until ?? now;
  const rows = st.rows.filter((r) => r.t >= from && r.t < end);
  out.period = { from: new Date(Math.max(from, st.since ?? from)).toISOString(), to: new Date(end).toISOString(), collectedAt: new Date(st.collectedAt).toISOString(), stale: now - st.collectedAt > 3 * 3600e3 };
  for (const r of rows) out.clients[r.client] = (out.clients[r.client] || 0) + 1;
  for (const [k, n] of Object.entries(st.others)) if (k.split("\t")[0] >= day(from)) { const c = k.split("\t")[1]; out.others[c] = (out.others[c] || 0) + n; }

  const by = {};
  for (const r of rows) if (r.client === "claude-code") (by[sid(r)] ??= []).push(r);
  for (const [s, rs] of Object.entries(by)) {
    const kind = kinds[s] ?? "unknown";
    const calls = rs.map((r) => ({ a: r.t - r.d, b: r.t })).sort((x, y) => x.a - y.a);
    const row = { session: s, kind, calls: calls.length, first: new Date(calls[0].a).toISOString(), last: new Date(calls.at(-1).b).toISOString() };
    out.sessions.push(row);
    if (kind === "direct") {
      out.direct.calls += calls.length;
      for (let i = 1; i < calls.length; i++) if (calls[i].a - calls[i - 1].a <= SAME) out.direct.parallelPairs++;
    } else if (kind === "codemode") {
      out.codemode.calls += calls.length;
      const ex = [[calls[0]]];
      for (let i = 1; i < calls.length; i++) {
        const g = ex.at(-1);
        if (calls[i].a - Math.max(...g.map((x) => x.b)) <= NEXT) g.push(calls[i]); else ex.push([calls[i]]);
      }
      out.codemode.executes += ex.length;
      out.codemode.loneCalls += ex.filter((g) => g.length === 1).length;
    } else { out.unknown.calls += calls.length; out.unknown.sessions.push(s); }
  }
  out.sessions.sort((x, y) => x.first.localeCompare(y.first));
  out.note = "会話ごとには分けられない。parallelPairs は直接の道具を並べて呼んだ候補、loneCalls は 1 回だけで Codemode を使った候補で、ほかの会話と重なると増減する目安";
  if(snapshot) return out
  console.log(JSON.stringify(out));
}

async function batch(st) {
  const now=Date.now(), cut=now-keepDays*86400e3
  const {events,invalid}=history(cut)
  const {catalog}=await import('../typesafe/skills.mjs')
  const skills=catalog().skills.map(s=>s.frontmatter.name)
  const calls=st.rows.concat(st.calls??[]).filter(r=>r.t>=cut)
  const routes=st.rows.length ? report(7,null,st) : null
  const out={generatedAt:new Date(now),keepDays,invalid,routes,...review(calls,events,skills,now)}
  const path=join(dir,'review.json')
  writeFileSync(path+'.tmp',JSON.stringify(out,null,2))
  renameSync(path+'.tmp',path)
  if(process.argv[2]==='review') console.log(JSON.stringify(out))
}

// 読めないときも黙らずに知らせる。
function watch() {
  let result;
  try {
    const st = load(), now = Date.now();
    if (!st.rows?.length) throw new Error("ログがまだ溜まっていない");
    result = judge([0, 1, 2, 3].map((i) => report(7, null, st, now - i * 7 * 86400e3)), st.since ?? now);
  } catch (e) {
    console.error(e);
    result = { notable: false, lines: ["溜めたログを集計できない。`node oci/mcp-usage/usage.mjs watch --dry` を OCI で動かして原因を見る"] };
  }
  const branch = rest[rest.indexOf("--branch") + 1];
  const issue = rest.includes("--dry") ? "知らせない (--dry)" : notify(result.lines, { branch: rest.includes("--branch") ? branch : undefined, notable: result.notable });
  console.log(JSON.stringify({ ...result, issue }));
}

const [cmd, ...rest] = process.argv.slice(2);
const opt = (k) => { const i = rest.indexOf(k); return i >= 0 ? Number(rest[i + 1]) : undefined; };
if (cmd === "collect") await collect();
else if (cmd === "review") await batch(load());
else if (cmd === "watch") watch();
else if (cmd === "mark") console.log(Date.now());
else if (cmd === "report") report(/^\d+$/.test(rest[0] ?? "") ? Number(rest[0]) : 7, opt("--mark"));
else die("usage: node usage.mjs collect | review | watch [--dry] [--branch 枝] | mark | report [日数] [--mark ms]");
