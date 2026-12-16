import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createSign } from "node:crypto";
import { verifyAccessJwt } from "../hub/access.ts";

const ISSUER = "https://team.example.com";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
const fetcher = async () => new Response(JSON.stringify({ keys: [jwk] }));
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");

function token(claims: Record<string, unknown>, kid = "k1") {
  const head = b64(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }));
  const body = b64(JSON.stringify(claims));
  const s = createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKey);
  return `${head}.${body}.${b64(s)}`;
}
const now = 1_800_000_000;
const good = { iss: ISSUER, aud: ["aud1"], email: "owner@example.com", sub: "u", exp: now + 60, iat: now };

test("a valid owner token passes", async () => {
  const c = await verifyAccessJwt(token(good), ISSUER, "owner@example.com", { fetcher, nowSec: now });
  assert.deepEqual(c?.aud, ["aud1"]);
});

test("wrong issuer, expiry, email, kid or signature fail", async () => {
  const v = (t: string | null) => verifyAccessJwt(t, ISSUER, "owner@example.com", { fetcher, nowSec: now });
  assert.equal(await v(null), null);
  assert.equal(await v(token({ ...good, iss: "https://evil.example.com" })), null);
  assert.equal(await v(token({ ...good, exp: now - 1 })), null);
  assert.equal(await v(token({ ...good, email: "someone@example.com" })), null);
  assert.equal(await v(token(good, "other")), null);
  const t = token(good);
  assert.equal(await v(t.slice(0, -4) + "AAAA"), null);
  assert.equal(await v("a.b"), null);
});

test("a service token passes only where a service token is expected", async () => {
  const svc = { iss: ISSUER, aud: ["aud1"], common_name: "abc123.access", sub: "", type: "app", exp: now + 60, iat: now };
  const v = (t: string, who: Parameters<typeof verifyAccessJwt>[2]) => verifyAccessJwt(t, ISSUER, who, { fetcher, nowSec: now });
  assert.equal((await v(token(svc), { serviceToken: "abc123.access" }))?.serviceToken, "abc123.access");
  assert.equal(await v(token(svc), { serviceToken: "other.access" }), null);
  assert.equal(await v(token(svc), "owner@example.com"), null);
  // 人のトークンはサービストークンの入口を通らない。
  assert.equal(await v(token({ ...good, common_name: "abc123.access" }), { serviceToken: "abc123.access" }), null);
  assert.equal(await v(token(good), { serviceToken: "abc123.access" }), null);
});
