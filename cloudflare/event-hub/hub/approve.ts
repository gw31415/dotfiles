// 承認のページ。持ち主がブラウザで開き、承認待ちの依頼を読んで承認か却下を選ぶ。
// Access (ブラウザでのログイン) の後ろに置き、Worker が JWT を確かめてからここを呼ぶ。
// MCP の入口からは承認できない (ポータルにつながるどの道具からも承認できないようにするため)。
import type { Hub } from "./core.ts";

export interface PageResult { status: number; html: string }

const ID = /^req_[a-f0-9]{24}$/;

function esc(v: unknown): string {
  return String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function page(title: string, body: string, status = 200): PageResult {
  return {
    status,
    html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>
body{font:16px/1.6 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f;background:#fff}
@media (prefers-color-scheme:dark){body{color:#f5f5f7;background:#111}.card{border-color:#333!important}}
h1{font-size:1.3rem}.card{border:1px solid #ddd;border-radius:12px;padding:1rem;margin:1rem 0}
dt{font-weight:600;margin-top:.6rem}dd{margin:0;white-space:pre-wrap;word-break:break-word}
.meta{font-size:.85rem;opacity:.7}form{display:inline}button{font:inherit;padding:.6rem 1.2rem;border-radius:10px;border:0;margin-right:.6rem}
.ok{background:#0a7d32;color:#fff}.no{background:#ddd;color:#111}a{color:inherit}
</style></head><body>${body}</body></html>`,
  };
}

function fields(data: Record<string, unknown>) {
  return `<dl>${Object.entries(data).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(typeof v === "string" ? v : JSON.stringify(v, null, 2))}</dd>`).join("")}</dl>`;
}

/** GET (一覧と 1 件) と POST (承認・却下) に答える。rest は path の後ろ (空なら一覧)。 */
export function approvalPage(hub: Hub, method: string, rest: string, form: URLSearchParams | null, sameOrigin: boolean): PageResult {
  const base = hub.config.approval!.path;
  if (rest === "") {
    if (method !== "GET") return page("使えない操作", "<p>この操作はできません。</p>", 405);
    const list = hub.heldList();
    const items = list.map((h) => `<div class="card"><a href="${esc(base + h.requestId)}"><strong>${esc(h.data.title ?? h.name)}</strong></a>
<div class="meta">${esc(h.name)} · ${esc(h.to ?? "全員")} 宛て · ${esc(h.createdAt)}</div></div>`).join("");
    return page("承認待ち", `<h1>承認待ち (${list.length})</h1>${items || "<p>承認待ちの依頼はありません。</p>"}`);
  }
  if (!ID.test(rest)) return page("見つからない", "<p>この依頼はありません。</p>", 404);
  if (method === "POST") {
    // Access のクッキーは SameSite=Strict。加えて同じオリジンからの送信だけを受ける。
    if (!sameOrigin) return page("断った", "<p>このページの外からの送信は受けません。</p>", 403);
    const action = form?.get("action");
    if (action !== "approve" && action !== "reject") return page("断った", "<p>承認か却下を選んでください。</p>", 400);
    const res = hub.decide(rest, action);
    if (!res) return page("見つからない", `<p>この依頼は承認待ちにありません (済んだか期限切れ)。</p><p><a href="${esc(base)}">承認待ちの一覧</a></p>`, 404);
    return "approved" in res
      ? page("承認した", `<h1>承認しました</h1><p>${esc(rest)} を届けました。</p><p><a href="${esc(base)}">承認待ちの一覧</a></p>`)
      : page("却下した", `<h1>却下しました</h1><p>${esc(rest)} は届けません。</p><p><a href="${esc(base)}">承認待ちの一覧</a></p>`);
  }
  if (method !== "GET") return page("使えない操作", "<p>この操作はできません。</p>", 405);
  const h = hub.heldList().find((x) => x.requestId === rest);
  if (!h) return page("見つからない", `<p>この依頼は承認待ちにありません (済んだか期限切れ)。</p><p><a href="${esc(base)}">承認待ちの一覧</a></p>`, 404);
  return page("承認待ち", `<h1>${esc(h.data.title ?? h.name)}</h1>
<p class="meta">${esc(h.name)} · ${esc(h.to ?? "全員")} 宛て · 出し手 ${esc(h.source)} · ${esc(h.createdAt)} · 期限 ${esc(h.expiresAt)}</p>
<p>承認すると、この中身がそのまま宛先に届きます。自分で頼んだものでなければ却下してください。</p>
<div class="card">${fields(h.data)}</div>
<form method="post"><input type="hidden" name="action" value="approve"><button class="ok">承認して届ける</button></form>
<form method="post"><input type="hidden" name="action" value="reject"><button class="no">却下</button></form>`);
}
