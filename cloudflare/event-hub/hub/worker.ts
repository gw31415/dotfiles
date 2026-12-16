// Worker と Durable Object の殻。設定 (HubConfig) を受け取り、fetch・scheduled と
// Durable Object のクラスを返す。束縛の名前は HUB (Durable Object) と HEALTH (KV)。
import { DurableObject } from "cloudflare:workers";
import { Hub, type Transport } from "./core.ts";
import { handleMessage } from "./mcp.ts";
import { verifyAccessJwt } from "./access.ts";
import { wellKnown } from "./discovery.ts";
import type { HubConfig } from "./types.ts";

export interface HubEnv {
  HUB: DurableObjectNamespace<HubObjectBase>;
  HEALTH: KVNamespace;
  [key: string]: unknown;
}

/** KV に置く点検の結果の鍵。OCI のタイマーが読む。 */
export const HEALTH_KEY = "health";

const transport: Transport = async (url, init) => {
  const res = await fetch(url, { method: "POST", headers: init.headers, body: init.body, redirect: "manual", signal: AbortSignal.timeout(10_000) });
  return { status: res.status, text: () => res.text() };
};

export abstract class HubObjectBase extends DurableObject {
  protected abstract hubConfig(): HubConfig;
  private hub?: Hub;
  private get h(): Hub {
    return (this.hub ??= new Hub(this.ctx.storage.sql, this.hubConfig(), { transport }));
  }
  async rpc(principal: string, msg: unknown, headers: [string, string][]): Promise<unknown | null> {
    const res = await handleMessage(this.h, principal, msg as never, new Headers(headers));
    await this.arm();
    return res;
  }
  async selfCheck() {
    const health = await this.h.selfCheck();
    await this.arm();
    return health;
  }
  async alarm() {
    await this.h.runDue();
    await this.arm();
  }
  private async arm() {
    const next = this.h.nextDue();
    if (next === null) return;
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > next) await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

export function createWorker(config: HubConfig): ExportedHandler<HubEnv> {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.startsWith("/.well-known/")) {
        const doc = await wellKnown(url, config);
        if (doc) return doc;
      }
      const principal = config.principals.find((p) => p.path === url.pathname);
      if (!principal) return json({ error: "not found" }, 404);
      if (request.method !== "POST") return json({ error: "POST only" }, 405, { allow: "POST" });
      const audience = env[principal.audienceEnv], owner = env[config.ownerEmailEnv];
      if (typeof audience !== "string" || !audience || typeof owner !== "string" || !owner) return json({ error: "not configured" }, 503);
      let who: string | { serviceToken: string } = owner;
      if (principal.serviceTokenEnv) {
        const id = env[principal.serviceTokenEnv];
        if (typeof id !== "string" || !id) return json({ error: "not configured" }, 503);
        who = { serviceToken: id };
      }
      const claims = await verifyAccessJwt(request.headers.get("cf-access-jwt-assertion"), config.accessTeamDomain, who);
      if (!claims || !claims.aud.includes(audience)) return json({ error: "unauthorized" }, 401);
      const text = await request.text();
      if (text.length > 65_536) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "request too large" } }, 413);
      let msg: unknown;
      try { msg = JSON.parse(text); } catch { return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400); }
      if (Array.isArray(msg) || !msg || typeof msg !== "object") {
        return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "one JSON-RPC message per request" } }, 400);
      }
      const keep = ["mcp-name", "mcp-protocol-version"];
      const headers = [...request.headers].filter(([k]) => keep.includes(k.toLowerCase())) as [string, string][];
      const stub = env.HUB.get(env.HUB.idFromName("hub"));
      const result = await stub.rpc(principal.name, msg, headers);
      return result === null ? new Response(null, { status: 202 }) : json(result);
    },
    async scheduled(_event, env) {
      const stub = env.HUB.get(env.HUB.idFromName("hub"));
      const health = await stub.selfCheck();
      await env.HEALTH.put(HEALTH_KEY, JSON.stringify(health));
    },
  };
}
