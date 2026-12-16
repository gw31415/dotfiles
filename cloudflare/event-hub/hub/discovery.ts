// OAuth の発見用の文書 (/.well-known/)。
import type { HubConfig } from "./types.ts";

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

/**
 * OAuth の発見用の文書。Access のアプリを入口の道ごとに分けると、Access は /.well-known/ を受け持たない
 * (ホスト全体を守るアプリなら Access が返す)。MCP の利用者 (ポータルなど) はここを読みにくるので、
 * Worker が同じ中身を返す: 保護される資源の文書 (RFC 9728) と、認可サーバー (Access) の文書の写し。
 */
export async function wellKnown(url: URL, config: HubConfig, fetcher: typeof fetch = fetch): Promise<Response | null> {
  const PR = "/.well-known/oauth-protected-resource", AS = "/.well-known/oauth-authorization-server";
  const p = url.pathname;
  if (p === PR || p.startsWith(PR + "/")) {
    const rest = p.slice(PR.length);
    if (rest && !config.principals.some((x) => x.path === rest)) return json({ error: "not found" }, 404);
    return json({ resource: url.origin + rest, authorization_servers: [config.accessTeamDomain] }, 200, { "cache-control": "public, max-age=3600" });
  }
  if (p === AS || p.startsWith(AS + "/") || p === "/.well-known/openid-configuration") {
    const r = await fetcher(`${config.accessTeamDomain}${AS}`, { cf: { cacheTtl: 3600 } } as RequestInit);
    if (!r.ok) return json({ error: "authorization server metadata unavailable" }, 502);
    return json(await r.json(), 200, { "cache-control": "public, max-age=3600" });
  }
  return null;
}

