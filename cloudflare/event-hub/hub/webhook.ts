// Standard Webhooks の署名と検証、受け口の URL の検査。

const enc = new TextEncoder();

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return null;
  try {
    const s = atob(b64);
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export function randomHex(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** whsec_<base64> の鍵 (24〜64 バイト) を読む。合わなければ null。 */
export function parseSecret(secret: unknown): Uint8Array | null {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) return null;
  const key = base64ToBytes(secret.slice("whsec_".length));
  if (!key || key.length < 24 || key.length > 64) return null;
  return key;
}

async function hmac(key: Uint8Array, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToBase64(new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data))));
}

/** 署名ヘッダの値。秘密の取り替えの間は古い鍵の署名も空白で並べる。 */
export async function sign(secrets: string[], id: string, timestamp: number, body: string): Promise<string> {
  const parts: string[] = [];
  for (const s of secrets) {
    const key = parseSecret(s);
    if (key) parts.push(`v1,${await hmac(key, `${id}.${timestamp}.${body}`)}`);
  }
  return parts.join(" ");
}

function constantTimeEqual(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export { constantTimeEqual };

/** 受け手の側の検証 (自分宛ての hub.canary で、署名まで通るかを確かめるのに使う)。 */
export async function verifySignature(
  secret: string, headers: Headers, body: string, nowSec: number, toleranceSec = 300,
): Promise<boolean> {
  const id = headers.get("webhook-id"), ts = Number(headers.get("webhook-timestamp")), sig = headers.get("webhook-signature");
  if (!id || !sig || !Number.isInteger(ts) || Math.abs(nowSec - ts) > toleranceSec) return false;
  const expected = (await sign([secret], id, ts, body)).slice(3);
  return sig.split(" ").some((p) => p.startsWith("v1,") && constantTimeEqual(p.slice(3), expected));
}

/** 受け口の URL を確かめる。だめなら理由を返す。 */
export function checkCallbackUrl(raw: unknown, allowedHosts: string[]): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return "url がない";
  let u: URL;
  try { u = new URL(raw); } catch { return "url の形ではない"; }
  if (u.protocol !== "https:") return "https ではない";
  if (u.username || u.password) return "url に認証情報がある";
  if (u.port && u.port !== "443") return "既定のポート以外";
  if (u.hash) return "url に # がある";
  const host = u.hostname.toLowerCase();
  if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return "IP アドレスの直書き";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(".")) {
    return "内側の名前";
  }
  const ok = allowedHosts.some((h) => h.startsWith("*.") ? host.endsWith(h.slice(1)) : host === h);
  return ok ? null : "許していないホスト";
}
