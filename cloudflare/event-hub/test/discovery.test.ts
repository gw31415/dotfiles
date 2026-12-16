import { test } from "node:test";
import assert from "node:assert/strict";
import { wellKnown } from "../hub/discovery.ts";
import { testConfig } from "./helpers.ts";

const config = testConfig();
const asDoc = { issuer: config.accessTeamDomain, token_endpoint: `${config.accessTeamDomain}/cdn-cgi/access/oauth/token` };
const seen: string[] = [];
const fetcher = (async (u: string) => { seen.push(String(u)); return new Response(JSON.stringify(asDoc)); }) as typeof fetch;
const get = (path: string, f = fetcher) => wellKnown(new URL("https://hub.example.com" + path), config, f);

test("protected-resource metadata names each entry path and Access as the authorization server", async () => {
  for (const p of config.principals) {
    const r = await get("/.well-known/oauth-protected-resource" + p.path);
    assert.equal(r?.status, 200);
    assert.deepEqual(await r!.json(), { resource: "https://hub.example.com" + p.path, authorization_servers: [config.accessTeamDomain] });
  }
  assert.equal((await get("/.well-known/oauth-protected-resource/nope"))?.status, 404);
  assert.equal(((await (await get("/.well-known/oauth-protected-resource"))!.json()) as { resource: string }).resource, "https://hub.example.com");
});

test("authorization-server metadata is Access's own document", async () => {
  for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server" + config.principals[0].path, "/.well-known/openid-configuration"]) {
    const r = await get(p);
    assert.equal(r?.status, 200);
    assert.deepEqual(await r!.json(), asDoc);
  }
  assert.equal(seen.every((u) => u === `${config.accessTeamDomain}/.well-known/oauth-authorization-server`), true);
  const down = (async () => new Response("x", { status: 500 })) as typeof fetch;
  assert.equal((await get("/.well-known/oauth-authorization-server", down))?.status, 502);
  assert.equal(await get("/.well-known/other"), null);
});
