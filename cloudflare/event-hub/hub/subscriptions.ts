import { ERR, MIN, RpcError, iso, type HubContext, type Sub } from "./context.ts";
import { canonicalJson, validate } from "./schema.ts";
import { checkCallbackUrl, constantTimeEqual, parseSecret, randomHex, sha256Hex, sign } from "./webhook.ts";
import type { Delivery } from "./delivery.ts";

export class Subscriptions {
  private readonly ctx: HubContext;
  private readonly delivery: Delivery;

  constructor(ctx: HubContext, delivery: Delivery) {
    this.ctx = ctx;
    this.delivery = delivery;
  }

  private callbackCode(p: string) {
    return this.ctx.principals.get(p)?.profile === "openai" ? ERR.callbackOpenAI : ERR.callbackSpec;
  }

  // ---- events/list ----
  listEvents(p: string) {
    return {
      resultType: "complete",
      events: this.ctx.config.eventTypes.filter((t) => this.ctx.readable(p, t.name)).map((t) => ({
        name: t.name, description: t.description, delivery: ["webhook"], inputSchema: t.inputSchema, payloadSchema: t.payloadSchema,
      })),
      nextCursor: null,
    };
  }

  // ---- events/subscribe ----
  async subscribe(p: string, params: Record<string, unknown>) {
    const name = params.name;
    if (typeof name !== "string" || !this.ctx.types.has(name) || !this.ctx.readable(p, name)) throw new RpcError(ERR.notFound, "unknown event");
    const type = this.ctx.types.get(name)!;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const argErr = validate(type.inputSchema, args);
    if (argErr.length) throw new RpcError(ERR.invalidParams, "invalid arguments", { errors: argErr });
    const delivery = params.delivery as Record<string, unknown> | undefined;
    if (!delivery || typeof delivery !== "object") throw new RpcError(ERR.invalidParams, "delivery is required");
    if (delivery.mode !== "webhook") throw new RpcError(ERR.unsupported, "only webhook delivery is supported", { supported: ["webhook"] });
    const url = delivery.url;
    const urlErr = checkCallbackUrl(url, this.ctx.config.callbackHosts);
    if (urlErr) {
      console.log(`subscribe refused: ${urlErr} (${typeof url === "string" ? safeHost(url) : "-"})`);
      throw new RpcError(ERR.invalidParams, `callback url refused: ${urlErr}`);
    }
    const secret = delivery.secret;
    if (!parseSecret(secret)) throw new RpcError(ERR.invalidParams, "secret must be whsec_ with a 24-64 byte key");
    return this.upsert(p, name, args, url as string, secret as string, params, false);
  }

  async upsert(p: string, name: string, args: Record<string, unknown>, url: string, secret: string,
    params: Record<string, unknown>, internal: boolean) {
    const now = this.ctx.now();
    const argsJson = canonicalJson(args);
    const id = "sub_" + (await sha256Hex(canonicalJson([p, url, name, argsJson]))).slice(0, 32);
    if (!internal) await this.ensureVerified(p, url, secret, id);

    const ttl = params.ttlMs;
    let lifetime = this.ctx.config.defaultTtlMs;
    if (typeof ttl === "number" && Number.isFinite(ttl)) lifetime = Math.min(Math.max(ttl, MIN), this.ctx.config.maxTtlMs);
    else if (ttl === null) lifetime = this.ctx.config.maxTtlMs; // 期限なしは認めず、最長を返す。
    const expires = internal ? null : now + lifetime;

    const existing = this.ctx.q<Sub>(`SELECT * FROM subs WHERE id = ?`, id)[0];
    const head = this.delivery.headSeq(), oldest = this.delivery.oldestSeq();
    let lastSeq = existing?.last_seq ?? head;
    let truncated = false;
    if (typeof params.cursor === "string") {
      const c = Number(params.cursor);
      if (!Number.isInteger(c) || c < 0 || c > head) throw new RpcError(ERR.invalidParams, "invalid cursor");
      lastSeq = c;
      if (oldest !== null && c < oldest - 1) truncated = true;
    }
    if (existing) {
      const rotating = existing.secret !== secret;
      this.ctx.q(`UPDATE subs SET secret = ?, old_secret = ?, old_until = ?, expires = ?, last_seq = ? WHERE id = ?`,
        secret, rotating ? existing.secret : existing.old_secret, rotating ? now + 60 * MIN : existing.old_until,
        expires, lastSeq, id);
    } else {
      this.ctx.q(`INSERT INTO subs (id, principal, name, args, url, secret, created, expires, last_seq, internal)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, p, name, argsJson, url, secret, now, expires, lastSeq, internal ? 1 : 0);
      this.ctx.q(`INSERT OR IGNORE INTO seen (principal, name) VALUES (?, ?)`, p, name);
    }
    this.delivery.wake(id);
    const sub = this.ctx.q<Sub>(`SELECT * FROM subs WHERE id = ?`, id)[0]!;
    return {
      resultType: "complete", id, refreshBefore: expires === null ? null : iso(expires),
      cursor: String(sub.last_seq), truncated, deliveryStatus: this.deliveryStatus(sub),
    };
  }

  deliveryStatus(sub: Sub) {
    const throttled = sub.next_at !== null && sub.attempt === 0 && sub.next_at > this.ctx.now();
    return {
      active: sub.failed_since === null,
      lastDeliveryAt: sub.last_delivery === null ? null : iso(sub.last_delivery),
      lastError: sub.last_error,
      failedSince: sub.failed_since === null ? null : iso(sub.failed_since),
      throttled,
      retryAfterMs: sub.next_at === null ? null : Math.max(0, sub.next_at - this.ctx.now()),
    };
  }

  private async ensureVerified(p: string, url: string, secret: string, subId: string) {
    const row = this.ctx.q<{ at: number }>(`SELECT at FROM verified WHERE principal = ? AND url = ?`, p, url)[0];
    if (row && this.ctx.now() - row.at < this.ctx.config.verificationTtlMs) return;
    const challenge = randomHex(24);
    const body = JSON.stringify({ type: "verification", challenge });
    const msgId = `msg_verification_${randomHex(12)}`;
    const ts = Math.floor(this.ctx.now() / 1000);
    let reason: string | null = null;
    try {
      const res = await this.ctx.transport(url, { headers: webhookHeaders(msgId, ts, await sign([secret], msgId, ts, body), subId), body });
      if (res.status >= 500) reason = "http_5xx";
      else if (res.status >= 300) reason = "http_4xx";
      else {
        let got: unknown;
        try { got = (JSON.parse(await res.text()) as { challenge?: unknown }).challenge; } catch { got = null; }
        if (typeof got !== "string" || !constantTimeEqual(got, challenge)) reason = "challenge_failed";
      }
    } catch (e) {
      reason = /timeout|abort/i.test(String(e)) ? "timeout" : /tls|certificate|ssl/i.test(String(e)) ? "tls_error" : "connection_refused";
    }
    if (reason) throw new RpcError(this.callbackCode(p), "callback verification failed", { reason });
    this.ctx.q(`INSERT INTO verified (principal, url, at) VALUES (?, ?, ?) ON CONFLICT(principal, url) DO UPDATE SET at = excluded.at`,
      p, url, this.ctx.now());
  }

  // ---- events/unsubscribe ----
  async unsubscribe(p: string, params: Record<string, unknown>) {
    const name = params.name, url = (params.delivery as Record<string, unknown> | undefined)?.url;
    if (typeof name !== "string" || typeof url !== "string") throw new RpcError(ERR.invalidParams, "name and delivery.url are required");
    const id = "sub_" + (await sha256Hex(canonicalJson([p, url, name, canonicalJson(params.arguments ?? {})])) ).slice(0, 32);
    this.ctx.q(`DELETE FROM subs WHERE id = ? AND principal = ? AND internal = 0`, id, p);
    return { resultType: "complete" };
  }
}

export function webhookHeaders(msgId: string, ts: number, signature: string, subId: string): Record<string, string> {
  return {
    "content-type": "application/json", "webhook-id": msgId, "webhook-timestamp": String(ts),
    "webhook-signature": signature, "x-mcp-subscription-id": subId,
  };
}

export function safeHost(url: string): string {
  try { return new URL(url).hostname; } catch { return "-"; }
}
