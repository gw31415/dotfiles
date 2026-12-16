// Cloudflare Access が付ける JWT (Cf-Access-Jwt-Assertion) を確かめ、audience から受け手を決める。
// 名乗りは信じず、どの Access アプリを通ってきたか (aud) と入口のパスの両方で受け手を決める。

interface Jwk { kid: string; kty: string; n: string; e: string; alg?: string }
let cache: { issuer: string; at: number; keys: Map<string, CryptoKey> } | null = null;

function b64url(s: string): Uint8Array {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return Uint8Array.from(atob(pad), (c) => c.charCodeAt(0));
}

async function keys(issuer: string, fetcher: typeof fetch, force = false): Promise<Map<string, CryptoKey>> {
  if (!force && cache && cache.issuer === issuer && Date.now() - cache.at < 5 * 60_000) return cache.keys;
  const res = await fetcher(`${issuer}/cdn-cgi/access/certs`, { redirect: "manual" });
  if (res.status !== 200) throw new Error("access certs unavailable");
  const body = (await res.json()) as { keys?: Jwk[] };
  const map = new Map<string, CryptoKey>();
  for (const k of (body.keys ?? []).slice(0, 8)) {
    if (k.kty !== "RSA" || !k.kid) continue;
    map.set(k.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: k.n, e: k.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  cache = { issuer, at: Date.now(), keys: map };
  return map;
}

export interface AccessClaims { aud: string[]; email: string; sub: string }

/** JWT を確かめる。issuer・期限・署名・メールが合えば claims を返す。 */
export async function verifyAccessJwt(token: string | null, issuer: string, ownerEmail: string,
  opts: { fetcher?: typeof fetch; nowSec?: number } = {}): Promise<AccessClaims | null> {
  if (!token || token.length > 16_384) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64url(parts[0]!))) as { alg?: string; kid?: string };
    const payload = JSON.parse(new TextDecoder().decode(b64url(parts[1]!))) as Record<string, unknown>;
    if (header.alg !== "RS256" || !header.kid) return null;
    const fetcher = opts.fetcher ?? fetch;
    let key = (await keys(issuer, fetcher)).get(header.kid);
    if (!key) key = (await keys(issuer, fetcher, true)).get(header.kid);
    if (!key) return null;
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]!), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!ok) return null;
    const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
    if (payload.iss !== issuer || typeof payload.exp !== "number" || payload.exp <= now) return null;
    if (typeof payload.nbf === "number" && payload.nbf > now + 60) return null;
    const aud = Array.isArray(payload.aud) ? payload.aud.filter((a): a is string => typeof a === "string") : typeof payload.aud === "string" ? [payload.aud] : [];
    if (typeof payload.email !== "string" || payload.email.toLowerCase() !== ownerEmail.toLowerCase() || typeof payload.sub !== "string") return null;
    return { aud, email: payload.email.toLowerCase(), sub: payload.sub };
  } catch {
    return null;
  }
}
