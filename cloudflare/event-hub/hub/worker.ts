// Worker と Durable Object の殻。設定 (HubConfig) を受け取り、fetch・scheduled と
// Durable Object のクラスを返す。束縛の名前は HUB (Durable Object) と HEALTH (KV)。
// socket の受け手 (Principal.socket) へは、その binding (Workers VPC) の connect() でつなぐ。
import { DurableObject } from "cloudflare:workers";
import { Hub, type Transport } from "./core.ts";
import { SocketLink } from "./socket.ts";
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

/** つなぎ損ねたときに待つ時間 (回ごと。使い切ったら最後の値)。 */
const SOCKET_RETRY_MS = [2_000, 10_000, 30_000, 60_000];
/** つながっているあいだの見張り。Durable Object が作り直されたら (deploy など) この alarm でつなぎ直す。 */
const SOCKET_WATCH_MS = 60_000;

export abstract class HubObjectBase extends DurableObject {
  protected abstract hubConfig(): HubConfig;
  private hub?: Hub;
  private links = new Map<string, SocketLink>();
  private socketFailures = new Map<string, number>();
  private get h(): Hub {
    return (this.hub ??= new Hub(this.ctx.storage.sql, this.hubConfig(), { transport, version: (this.env as { VERSION?: { id?: string } }).VERSION?.id }));
  }
  async rpc(principal: string, msg: unknown, headers: [string, string][]): Promise<unknown | null> {
    const res = await handleMessage(this.h, principal, msg as never, new Headers(headers));
    this.kickSockets();
    await this.arm();
    return res;
  }
  async selfCheck() {
    const health = await this.h.selfCheck();
    this.kickSockets();
    await this.arm();
    return health;
  }
  async alarm() {
    await this.h.runDue();
    this.kickSockets();
    await this.arm();
  }

  /** 渡す作業のある socket の受け手につなぐ (つながっていれば、新しい作業と取り消しを送る)。 */
  private kickSockets() {
    const alive = [...this.links].filter(([, link]) => link.alive).map(([name]) => name);
    for (const name of new Set([...alive, ...this.h.socketWanted()])) {
      const p = this.h.principal(name);
      if (!p?.socket) continue;
      let link = this.links.get(name);
      if (!link) {
        const { binding, address } = p.socket;
        link = new SocketLink(this.h, name, () => {
          const net = (this.env as Record<string, unknown>)[binding] as { connect?: (a: string) => unknown } | undefined;
          if (!net?.connect) throw new Error(`binding ${binding} has no connect()`);
          return net.connect(address) as never;
        });
        this.links.set(name, link);
      }
      const wasAlive = link.alive;
      const run = link.kick();
      if (!run || wasAlive) continue;
      this.ctx.waitUntil(run.then(async (ok) => {
        this.socketFailures.set(name, ok ? 0 : (this.socketFailures.get(name) ?? 0) + 1);
        // 閉じている間に増えた依頼や、切れたあとのつなぎ直しは alarm で。
        await this.arm();
      }));
    }
  }

  private socketDue(): number | null {
    let next: number | null = null;
    for (const name of this.h.socketWanted()) {
      const link = this.links.get(name), n = this.socketFailures.get(name) ?? 0;
      const at = link?.alive ? Date.now() + SOCKET_WATCH_MS
        : n === 0 ? Date.now() : Date.now() + SOCKET_RETRY_MS[Math.min(n, SOCKET_RETRY_MS.length) - 1]!;
      next = next === null ? at : Math.min(next, at);
    }
    return next;
  }

  private async arm() {
    const hubNext = this.h.nextDue(), sockNext = this.socketDue();
    const next = hubNext === null ? sockNext : sockNext === null ? hubNext : Math.min(hubNext, sockNext);
    if (next === null) return;
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > next || (cur < Date.now() - 1000)) await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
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
      const principal = config.principals.find((p) => p.path !== undefined && p.path === url.pathname);
      if (!principal || !principal.audienceEnv) return json({ error: "not found" }, 404);
      if (request.method !== "POST") return json({ error: "POST only" }, 405, { allow: "POST" });
      const audience = env[principal.audienceEnv], owner = env[config.ownerEmailEnv];
      if (typeof audience !== "string" || !audience || typeof owner !== "string" || !owner) return json({ error: "not configured" }, 503);
      const claims = await verifyAccessJwt(request.headers.get("cf-access-jwt-assertion"), config.accessTeamDomain, owner);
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
