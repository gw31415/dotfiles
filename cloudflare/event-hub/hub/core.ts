// ハブの本体。Durable Object の SQLite (と同じ形の exec を持つもの) の上で動く。
// 受け手・出し手・種類・上限は HubConfig から受け取り、ここには環境に依存する値を置かない。
import { assertSchema, canonicalJson, validate } from "./schema.ts";
import { checkCallbackUrl, constantTimeEqual, parseSecret, randomHex, sha256Hex, sign, verifySignature } from "./webhook.ts";
import type { EventType, HubConfig, Principal } from "./types.ts";

export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export interface TransportResponse { status: number; text(): Promise<string> }
export type Transport = (url: string, init: { headers: Record<string, string>; body: string }) => Promise<TransportResponse>;

export class RpcError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export const ERR = {
  invalidParams: -32602,
  headerMismatch: -32020,
  notFound: -32023,
  forbidden: -32024,
  unsupported: -32026,
  callbackSpec: -32027,
  callbackOpenAI: -32015,
} as const;

/** ハブ自身の名前。警報と hub.canary の出し手、自己点検の受け手。 */
export const HUB = "hub";
const CANARY_URL = "internal:canary";

interface Sub {
  id: string; principal: string; name: string; args: string; url: string; secret: string;
  old_secret: string | null; old_until: number | null; created: number; expires: number | null;
  last_seq: number; next_at: number | null; attempt: number; msg_id: string | null; msg_seq: number | null;
  failed_since: number | null; last_error: string | null; last_delivery: number | null; internal: number;
}
interface EventRow { seq: number; id: string; name: string; ts: number; data: string; source: string; recipient: string | null }

export interface Problem { key: string; detail: string; since: number }
export interface Health {
  checkedAt: string;
  ok: boolean;
  problems: { key: string; detail: string; since: string }[];
  today: Record<string, Record<string, number>>;
}

const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

export class Hub {
  readonly config: HubConfig;
  private sql: SqlLike;
  private now: () => number;
  private transport: Transport;
  private types: Map<string, EventType>;
  private principals: Map<string, Principal>;

  constructor(sql: SqlLike, config: HubConfig, opts: { transport: Transport; now?: () => number }) {
    this.sql = sql;
    this.config = config;
    this.transport = opts.transport;
    this.now = opts.now ?? (() => Date.now());
    this.types = new Map(config.eventTypes.map((t) => [t.name, t]));
    this.principals = new Map(config.principals.map((p) => [p.name, p]));
    for (const t of config.eventTypes) { assertSchema(t.inputSchema, `${t.name}.input`); assertSchema(t.payloadSchema, `${t.name}.payload`); }
    if (config.eventTypes.some((t) => t.approval) && !config.approval) throw new Error("approval の種類があるのに approval の設定が無い");
    this.init();
  }

  private q<T = Record<string, unknown>>(query: string, ...b: unknown[]): T[] {
    return this.sql.exec(query, ...b).toArray() as T[];
  }

  private init() {
    this.q(`CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      ts INTEGER NOT NULL, data TEXT NOT NULL, source TEXT NOT NULL, recipient TEXT, dedupe TEXT, superseded INTEGER NOT NULL DEFAULT 0)`);
    this.q(`CREATE INDEX IF NOT EXISTS events_name ON events(name, seq)`);
    this.q(`CREATE TABLE IF NOT EXISTS subs (id TEXT PRIMARY KEY, principal TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL,
      url TEXT NOT NULL, secret TEXT NOT NULL, old_secret TEXT, old_until INTEGER, created INTEGER NOT NULL, expires INTEGER,
      last_seq INTEGER NOT NULL, next_at INTEGER, attempt INTEGER NOT NULL DEFAULT 0, msg_id TEXT, msg_seq INTEGER,
      failed_since INTEGER, last_error TEXT, last_delivery INTEGER, internal INTEGER NOT NULL DEFAULT 0)`);
    this.q(`CREATE TABLE IF NOT EXISTS verified (principal TEXT NOT NULL, url TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (principal, url))`);
    this.q(`CREATE TABLE IF NOT EXISTS buckets (principal TEXT NOT NULL, pool TEXT NOT NULL, tokens REAL NOT NULL, updated INTEGER NOT NULL,
      day TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (principal, pool))`);
    this.q(`CREATE TABLE IF NOT EXISTS sends (principal TEXT PRIMARY KEY, last_send INTEGER NOT NULL)`);
    this.q(`CREATE TABLE IF NOT EXISTS alerts (key TEXT PRIMARY KEY, since INTEGER NOT NULL, detail TEXT NOT NULL)`);
    this.q(`CREATE TABLE IF NOT EXISTS seen (principal TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (principal, name))`);
    this.q(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    this.q(`CREATE TABLE IF NOT EXISTS held (id TEXT PRIMARY KEY, name TEXT NOT NULL, data TEXT NOT NULL, source TEXT NOT NULL,
      recipient TEXT, created INTEGER NOT NULL, expires INTEGER NOT NULL)`);
    this.q(`CREATE TABLE IF NOT EXISTS stats (day TEXT NOT NULL, principal TEXT NOT NULL, counter TEXT NOT NULL, value INTEGER NOT NULL,
      PRIMARY KEY (day, principal, counter))`);
  }

  // ---- 小物 ----
  private meta(key: string): string | null {
    return this.q<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, key)[0]?.value ?? null;
  }
  private setMeta(key: string, value: string) {
    this.q(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value);
  }
  /** 設定の時刻帯での日付 (YYYY-MM-DD)。 */
  day(ms = this.now()): string {
    return new Date(ms + this.config.timeZoneOffsetMinutes * MIN).toISOString().slice(0, 10);
  }
  private localTime(day: string, hhmm: string): number {
    return Date.parse(`${day}T${hhmm}:00Z`) - this.config.timeZoneOffsetMinutes * MIN;
  }
  private count(principal: string, counter: string, by = 1) {
    if (by <= 0) return;
    this.q(`INSERT INTO stats (day, principal, counter, value) VALUES (?, ?, ?, ?)
      ON CONFLICT(day, principal, counter) DO UPDATE SET value = value + excluded.value`, this.day(), principal, counter, by);
  }
  principal(name: string): Principal | undefined { return this.principals.get(name); }
  /** 入口ごとの呼び出しを数え、断った最後の 1 件を残す (疎通の確認用。events_status と点検に出る)。 */
  noteRpc(principal: string, method: string, error?: string) {
    this.count(principal, `rpc:${method}`);
    if (error !== undefined) this.setMeta(`last_rpc_error:${principal}`, JSON.stringify({ at: iso(this.now()), method, error }));
  }
  private readable(p: string, name: string): boolean {
    if (p === HUB) return name === "hub.canary";
    return this.principals.get(p)?.canRead.includes(name) ?? false;
  }
  private callbackCode(p: string) {
    return this.principals.get(p)?.profile === "openai" ? ERR.callbackOpenAI : ERR.callbackSpec;
  }

  // ---- events/list ----
  listEvents(p: string) {
    return {
      resultType: "complete",
      events: this.config.eventTypes.filter((t) => this.readable(p, t.name)).map((t) => ({
        name: t.name, description: t.description, delivery: ["webhook"], inputSchema: t.inputSchema, payloadSchema: t.payloadSchema,
      })),
      nextCursor: null,
    };
  }

  // ---- events/subscribe ----
  async subscribe(p: string, params: Record<string, unknown>) {
    const name = params.name;
    if (typeof name !== "string" || !this.types.has(name) || !this.readable(p, name)) throw new RpcError(ERR.notFound, "unknown event");
    const type = this.types.get(name)!;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const argErr = validate(type.inputSchema, args);
    if (argErr.length) throw new RpcError(ERR.invalidParams, "invalid arguments", { errors: argErr });
    const delivery = params.delivery as Record<string, unknown> | undefined;
    if (!delivery || typeof delivery !== "object") throw new RpcError(ERR.invalidParams, "delivery is required");
    if (delivery.mode !== "webhook") throw new RpcError(ERR.unsupported, "only webhook delivery is supported", { supported: ["webhook"] });
    const url = delivery.url;
    const urlErr = checkCallbackUrl(url, this.config.callbackHosts);
    if (urlErr) {
      console.log(`subscribe refused: ${urlErr} (${typeof url === "string" ? safeHost(url) : "-"})`);
      throw new RpcError(ERR.invalidParams, `callback url refused: ${urlErr}`);
    }
    const secret = delivery.secret;
    if (!parseSecret(secret)) throw new RpcError(ERR.invalidParams, "secret must be whsec_ with a 24-64 byte key");
    return this.upsert(p, name, args, url as string, secret as string, params, false);
  }

  private async upsert(p: string, name: string, args: Record<string, unknown>, url: string, secret: string,
    params: Record<string, unknown>, internal: boolean) {
    const now = this.now();
    const argsJson = canonicalJson(args);
    const id = "sub_" + (await sha256Hex(canonicalJson([p, url, name, argsJson]))).slice(0, 32);
    if (!internal) await this.ensureVerified(p, url, secret, id);

    const ttl = params.ttlMs;
    let lifetime = this.config.defaultTtlMs;
    if (typeof ttl === "number" && Number.isFinite(ttl)) lifetime = Math.min(Math.max(ttl, MIN), this.config.maxTtlMs);
    else if (ttl === null) lifetime = this.config.maxTtlMs; // 期限なしは認めず、最長を返す。
    const expires = internal ? null : now + lifetime;

    const existing = this.q<Sub>(`SELECT * FROM subs WHERE id = ?`, id)[0];
    const head = this.headSeq(), oldest = this.oldestSeq();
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
      this.q(`UPDATE subs SET secret = ?, old_secret = ?, old_until = ?, expires = ?, last_seq = ? WHERE id = ?`,
        secret, rotating ? existing.secret : existing.old_secret, rotating ? now + 60 * MIN : existing.old_until,
        expires, lastSeq, id);
    } else {
      this.q(`INSERT INTO subs (id, principal, name, args, url, secret, created, expires, last_seq, internal)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, p, name, argsJson, url, secret, now, expires, lastSeq, internal ? 1 : 0);
      this.q(`INSERT OR IGNORE INTO seen (principal, name) VALUES (?, ?)`, p, name);
    }
    this.wake(id);
    const sub = this.q<Sub>(`SELECT * FROM subs WHERE id = ?`, id)[0]!;
    return {
      resultType: "complete", id, refreshBefore: expires === null ? null : iso(expires),
      cursor: String(sub.last_seq), truncated, deliveryStatus: this.deliveryStatus(sub),
    };
  }

  private deliveryStatus(sub: Sub) {
    const throttled = sub.next_at !== null && sub.attempt === 0 && sub.next_at > this.now();
    return {
      active: sub.failed_since === null,
      lastDeliveryAt: sub.last_delivery === null ? null : iso(sub.last_delivery),
      lastError: sub.last_error,
      failedSince: sub.failed_since === null ? null : iso(sub.failed_since),
      throttled,
      retryAfterMs: sub.next_at === null ? null : Math.max(0, sub.next_at - this.now()),
    };
  }

  private async ensureVerified(p: string, url: string, secret: string, subId: string) {
    const row = this.q<{ at: number }>(`SELECT at FROM verified WHERE principal = ? AND url = ?`, p, url)[0];
    if (row && this.now() - row.at < this.config.verificationTtlMs) return;
    const challenge = randomHex(24);
    const body = JSON.stringify({ type: "verification", challenge });
    const msgId = `msg_verification_${randomHex(12)}`;
    const ts = Math.floor(this.now() / 1000);
    let reason: string | null = null;
    try {
      const res = await this.transport(url, { headers: this.headers(msgId, ts, await sign([secret], msgId, ts, body), subId), body });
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
    this.q(`INSERT INTO verified (principal, url, at) VALUES (?, ?, ?) ON CONFLICT(principal, url) DO UPDATE SET at = excluded.at`,
      p, url, this.now());
  }

  private headers(msgId: string, ts: number, signature: string, subId: string): Record<string, string> {
    return {
      "content-type": "application/json", "webhook-id": msgId, "webhook-timestamp": String(ts),
      "webhook-signature": signature, "x-mcp-subscription-id": subId,
    };
  }

  // ---- events/unsubscribe ----
  async unsubscribe(p: string, params: Record<string, unknown>) {
    const name = params.name, url = (params.delivery as Record<string, unknown> | undefined)?.url;
    if (typeof name !== "string" || typeof url !== "string") throw new RpcError(ERR.invalidParams, "name and delivery.url are required");
    const id = "sub_" + (await sha256Hex(canonicalJson([p, url, name, canonicalJson(params.arguments ?? {})])) ).slice(0, 32);
    this.q(`DELETE FROM subs WHERE id = ? AND principal = ? AND internal = 0`, id, p);
    return { resultType: "complete" };
  }

  // ---- 発行 ----
  /**
   * 出し手が出す。request の種類はハブが requestId と requestedAt を付けて { requestId, eventId, cursor } を返す。
   * approval の種類は承認待ちに置き、{ held: true, requestId, approveUrl } を返す。
   */
  publish(source: string, name: string, data: unknown, to?: string) {
    return this.emit(source, name, data, to, false);
  }

  private emit(source: string, name: string, data: unknown, to: string | undefined, approved: boolean) {
    const type = this.types.get(name);
    if (!type) throw new RpcError(ERR.notFound, "unknown event");
    if (source !== HUB) {
      const rule = this.principals.get(source)?.canPublish.find((r) => r.name === name);
      if (!rule) throw new RpcError(ERR.forbidden, "this sender may not publish this event");
      if (to !== undefined && !(rule.to ?? []).includes(to)) throw new RpcError(ERR.forbidden, "this recipient is not allowed");
    }
    if (to !== undefined && type.to === "forbidden") throw new RpcError(ERR.invalidParams, "this event takes no recipient");
    if (to === undefined && type.to === "required") throw new RpcError(ERR.invalidParams, "this event needs a recipient");
    if (to !== undefined && to !== HUB && !this.principals.has(to)) throw new RpcError(ERR.invalidParams, "unknown recipient");
    if ((type.request || type.approval) && !approved && source !== HUB) {
      this.checkRequest(type, data);
      if (type.approval) return this.hold(source, type, data, to);
      const requestId = `req_${randomHex(12)}`;
      const res = this.emit(source, name, { ...(data as object), requestId, requestedAt: iso(this.now()) }, to, true) as { eventId: string; cursor: string };
      return { requestId, ...res };
    }
    const errors = validate(type.payloadSchema, data);
    if (errors.length) throw new RpcError(ERR.invalidParams, "data does not match the event's payloadSchema", { errors });

    const now = this.now();
    let dedupe: string | null = null;
    if (type.dedupe) {
      const d = data as Record<string, unknown>;
      dedupe = canonicalJson([name, to ?? null, ...type.dedupe.keys.map((k) => d[k] ?? null)]);
      const n = this.q<{ n: number }>(`SELECT COUNT(*) AS n FROM events WHERE dedupe = ? AND ts > ? AND superseded = 0`,
        dedupe, now - type.dedupe.windowMs)[0]!.n;
      this.q(`UPDATE events SET superseded = 1 WHERE dedupe = ? AND ts > ? AND superseded = 0`, dedupe, now - type.dedupe.windowMs);
      this.count(source, "deduped", n);
    }
    const id = `evt_${randomHex(16)}`;
    this.q(`INSERT INTO events (id, name, ts, data, source, recipient, dedupe) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, name, now, JSON.stringify(data), source, to ?? null, dedupe);
    const seq = this.headSeq();
    this.count(source, "published");
    for (const s of this.q<{ id: string }>(`SELECT id FROM subs WHERE name = ?`, name)) this.wake(s.id);
    return { eventId: id, cursor: String(seq) };
  }

  // ---- 依頼と承認待ち ----
  /** 依頼の data を、ハブが付ける 2 つを仮に足して確かめる。出し手が付けてきたら断る。 */
  private checkRequest(type: EventType, data: unknown) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new RpcError(ERR.invalidParams, "data must be an object");
    if ("requestId" in data || "requestedAt" in data) throw new RpcError(ERR.invalidParams, "requestId と requestedAt はハブが付ける");
    const errors = validate(type.payloadSchema, { ...data, requestId: `req_${"0".repeat(24)}`, requestedAt: iso(this.now()) });
    if (errors.length) throw new RpcError(ERR.invalidParams, "data does not match the event's payloadSchema", { errors });
  }

  private hold(source: string, type: EventType, data: unknown, to: string | undefined) {
    const a = this.config.approval!;
    const now = this.now();
    this.q(`DELETE FROM held WHERE expires < ?`, now);
    const waiting = this.q<{ n: number }>(`SELECT COUNT(*) AS n FROM held WHERE source = ?`, source)[0]!.n;
    if (waiting >= a.maxPending) throw new RpcError(ERR.forbidden, "too many requests are waiting for approval");
    const id = `req_${randomHex(12)}`, expires = now + a.ttlMs;
    this.q(`INSERT INTO held (id, name, data, source, recipient, created, expires) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, type.name, JSON.stringify(data), source, to ?? null, now, expires);
    this.count(source, "held");
    return { held: true, requestId: id, approveUrl: a.baseUrl + id, expiresAt: iso(expires) };
  }

  /** 承認待ちの一覧 (古い順)。期限の切れたものは消す。 */
  heldList() {
    this.q(`DELETE FROM held WHERE expires < ?`, this.now());
    return this.q<{ id: string; name: string; data: string; source: string; recipient: string | null; created: number; expires: number }>(
      `SELECT * FROM held ORDER BY created`).map((h) => ({
      requestId: h.id, name: h.name, source: h.source, to: h.recipient, data: JSON.parse(h.data) as Record<string, unknown>,
      createdAt: iso(h.created), expiresAt: iso(h.expires), approveUrl: (this.config.approval?.baseUrl ?? "") + h.id,
    }));
  }

  /** 持ち主の答え。approve なら届け、reject なら捨てる。無い (期限切れ・済み) なら null。 */
  decide(id: string, action: "approve" | "reject") {
    const h = this.heldList().find((x) => x.requestId === id);
    if (!h) return null;
    this.q(`DELETE FROM held WHERE id = ?`, id);
    if (action === "reject") { this.count(h.source, "rejected"); return { rejected: true as const, requestId: id }; }
    const res = this.emit(h.source, h.name, { ...h.data, requestId: id, requestedAt: h.createdAt }, h.to ?? undefined, true) as { eventId: string; cursor: string };
    this.count(h.source, "approved");
    return { approved: true as const, requestId: id, ...res };
  }

  // ---- events_recent ----
  /**
   * 読める種類のイベントを読む (返事の確かめ用)。after (cursor) が無ければ新しい limit 件、あればその後を古い順に。
   * 管理の入口でなければ、自分宛てか宛先の無いものだけ。
   */
  recent(p: string, args: Record<string, unknown>) {
    const pr = this.principals.get(p);
    if (!pr) throw new RpcError(ERR.forbidden, "unknown reader");
    const name = args.name, afterRaw = args.after, limitRaw = args.limit ?? 20;
    if (name !== undefined && (typeof name !== "string" || !this.readable(p, name))) throw new RpcError(ERR.forbidden, "this reader may not read this event");
    if (typeof limitRaw !== "number" || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) throw new RpcError(ERR.invalidParams, "limit must be 1-100");
    let after: number | null = null;
    if (afterRaw !== undefined) {
      after = typeof afterRaw === "string" && /^\d{1,15}$/.test(afterRaw) ? Number(afterRaw) : NaN;
      if (!Number.isInteger(after) || after > this.headSeq()) throw new RpcError(ERR.invalidParams, "invalid cursor");
    }
    const names = name !== undefined ? [name] : pr.canRead;
    if (!names.length) return { events: [], cursor: String(after ?? this.headSeq()), more: false, truncated: false };
    const where = [`name IN (${names.map(() => "?").join(", ")})`, "superseded = 0"];
    const binds: unknown[] = [...names];
    if (!pr.admin) { where.push("(recipient IS NULL OR recipient = ?)"); binds.push(p); }
    if (after !== null) { where.push("seq > ?"); binds.push(after); }
    const rows = this.q<EventRow>(`SELECT seq, id, name, ts, data, source, recipient FROM events WHERE ${where.join(" AND ")}
      ORDER BY seq ${after === null ? "DESC" : "ASC"} LIMIT ?`, ...binds, limitRaw + 1);
    const more = rows.length > limitRaw;
    const page = rows.slice(0, limitRaw);
    if (after === null) page.reverse();
    const oldest = this.oldestSeq();
    return {
      events: page.map((e) => ({ eventId: e.id, name: e.name, timestamp: iso(e.ts), source: e.source, to: e.recipient, data: JSON.parse(e.data), cursor: String(e.seq) })),
      cursor: String(page.length ? page[page.length - 1]!.seq : (after ?? this.headSeq())),
      more: after === null ? false : more,
      truncated: after !== null && oldest !== null && after < oldest - 1,
    };
  }

  private headSeq(): number {
    // 古いイベントを消すときも最後の 1 件は残すので、MAX(seq) が戻ることはない。
    return this.q<{ s: number | null }>(`SELECT MAX(seq) AS s FROM events`)[0]?.s ?? 0;
  }
  private oldestSeq(): number | null {
    return this.q<{ s: number | null }>(`SELECT MIN(seq) AS s FROM events`)[0]?.s ?? null;
  }

  /** 未配信があれば、その購読の次の送る時刻を決める (今すぐが既定)。 */
  private wake(subId: string) {
    const sub = this.q<Sub>(`SELECT * FROM subs WHERE id = ?`, subId)[0];
    if (!sub || sub.next_at !== null) return;
    if (this.pending(sub, 1).length) this.q(`UPDATE subs SET next_at = ? WHERE id = ?`, this.now(), subId);
  }

  private matches(sub: Sub, e: EventRow): boolean {
    if (e.recipient !== null && e.recipient !== sub.principal) return false;
    if (!sub.internal && e.source === sub.principal) return false; // 自分の出した合図で自分を起こさない
    if (sub.internal && e.recipient !== HUB) return false;
    const keys = this.types.get(sub.name)?.filterKeys ?? [];
    const args = JSON.parse(sub.args) as Record<string, unknown>, data = JSON.parse(e.data) as Record<string, unknown>;
    return keys.every((k) => args[k] === undefined || args[k] === data[k]);
  }

  private pending(sub: Sub, limit: number): EventRow[] {
    const out: EventRow[] = [];
    let after = sub.last_seq;
    while (out.length < limit) {
      const rows = this.q<EventRow>(`SELECT seq, id, name, ts, data, source, recipient FROM events
        WHERE name = ? AND seq > ? AND superseded = 0 ORDER BY seq LIMIT 100`, sub.name, after);
      if (!rows.length) break;
      for (const r of rows) if (this.matches(sub, r) && out.length < limit) out.push(r);
      after = rows[rows.length - 1]!.seq;
    }
    return out;
  }

  /** 設定で読めなくなった種類の購読を消す (canRead から外すと、ハブの側から購読を止められる)。 */
  private prune() {
    for (const s of this.q<{ id: string; principal: string; name: string }>(`SELECT id, principal, name FROM subs WHERE internal = 0`)) {
      if (!this.readable(s.principal, s.name)) {
        this.q(`DELETE FROM subs WHERE id = ?`, s.id);
        this.count(s.principal, "pruned");
      }
    }
  }

  /** 次に alarm を張る時刻 (無ければ null)。 */
  nextDue(): number | null {
    return this.q<{ t: number | null }>(`SELECT MIN(next_at) AS t FROM subs WHERE next_at IS NOT NULL`)[0]?.t ?? null;
  }

  // ---- 配信 ----
  async runDue(): Promise<number | null> {
    const now = this.now();
    this.setMeta("last_alarm", String(now));
    this.q(`DELETE FROM subs WHERE expires IS NOT NULL AND expires < ?`, now);
    this.prune();
    const flushed = new Set<string>();
    const due = this.q<Sub>(`SELECT * FROM subs WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at`, now);
    for (const sub of due) await this.flush(sub, flushed);
    return this.nextDue();
  }

  private async flush(sub: Sub, flushed: Set<string>) {
    const events = this.pending(sub, 50);
    if (!events.length) { this.q(`UPDATE subs SET next_at = NULL WHERE id = ?`, sub.id); return; }
    const p = this.principals.get(sub.principal);
    const pool = this.types.get(sub.name)?.alert ? "alert" : "normal";
    const key = `${sub.principal}:${pool}`;
    const now = this.now();
    if (!sub.internal && sub.attempt === 0 && !flushed.has(key)) {
      // 続けて来たときは、前に送ってから batchWindowMs たつまで待って 1 度に送る。
      const last = this.q<{ last_send: number }>(`SELECT last_send FROM sends WHERE principal = ?`, sub.principal)[0]?.last_send;
      if (last !== undefined && now - last < this.config.batchWindowMs && events[0]!.ts > last) {
        this.q(`UPDATE subs SET next_at = ? WHERE id = ?`, last + this.config.batchWindowMs, sub.id);
        return;
      }
      if (p?.limits) {
        const wait = this.take(sub.principal, pool, p.limits);
        if (wait !== 0) {
          this.count(sub.principal, "limited");
          this.q(`UPDATE subs SET next_at = ? WHERE id = ?`, now + wait, sub.id);
          return;
        }
      }
      flushed.add(key);
    }
    let sent = 0;
    for (const e of events) {
      const r = await this.deliver(sub, e);
      const t = this.now();
      if (r === "ok" || r === "skip") {
        this.q(`UPDATE subs SET last_seq = ?, attempt = 0, msg_id = NULL, msg_seq = NULL, failed_since = NULL,
          last_error = ?, last_delivery = CASE WHEN ? THEN ? ELSE last_delivery END WHERE id = ?`,
          e.seq, r === "skip" ? "http_413" : null, r === "ok" ? 1 : 0, t, sub.id);
        if (r === "ok") sent++;
        continue;
      }
      if (r === "gone") { this.q(`DELETE FROM subs WHERE id = ?`, sub.id); return; }
      const cur = this.q<Sub>(`SELECT * FROM subs WHERE id = ?`, sub.id)[0]!;
      const attempt = cur.attempt + 1;
      const backoff = this.config.retryScheduleMs[Math.min(attempt - 1, this.config.retryScheduleMs.length - 1)]!;
      this.q(`UPDATE subs SET attempt = ?, next_at = ?, failed_since = COALESCE(failed_since, ?), last_error = ? WHERE id = ?`,
        attempt, t + backoff, t, r, sub.id);
      this.count(sub.principal, "failed");
      break;
    }
    if (sent) {
      this.q(`INSERT INTO sends (principal, last_send) VALUES (?, ?) ON CONFLICT(principal) DO UPDATE SET last_send = excluded.last_send`,
        sub.principal, this.now());
      this.count(sub.principal, "delivered", sent);
      if (sent > 1) this.count(sub.principal, "batched", sent - 1);
    }
    const after = this.q<Sub>(`SELECT * FROM subs WHERE id = ?`, sub.id)[0];
    if (after && after.attempt === 0) {
      this.q(`UPDATE subs SET next_at = ? WHERE id = ?`, this.pending(after, 1).length ? this.now() : null, sub.id);
    }
  }

  /** トークンを 1 つ取る。取れたら 0、取れなければ次に取れるまでの ms。 */
  private take(principal: string, pool: string, limits: { burst: number; refillPerMinute: number; perDay: number; alertsPerDay: number }): number {
    const now = this.now(), today = this.day(now);
    const row = this.q<{ tokens: number; updated: number; day: string; count: number }>(
      `SELECT tokens, updated, day, count FROM buckets WHERE principal = ? AND pool = ?`, principal, pool)[0];
    const burst = pool === "alert" ? limits.alertsPerDay : limits.burst;
    const perDay = pool === "alert" ? limits.alertsPerDay : limits.perDay;
    let tokens = row ? Math.min(burst, row.tokens + ((now - row.updated) / MIN) * (pool === "alert" ? burst : limits.refillPerMinute)) : burst;
    let count = row && row.day === today ? row.count : 0;
    let wait = 0;
    if (count >= perDay) {
      wait = this.localTime(this.day(now + 24 * 60 * MIN), "00:00") - now;
      this.setMeta(`rate_limited:${principal}:${pool}`, today);
    } else if (tokens < 1) {
      wait = Math.ceil(((1 - tokens) / limits.refillPerMinute) * MIN);
    } else {
      tokens -= 1;
      count += 1;
    }
    this.q(`INSERT INTO buckets (principal, pool, tokens, updated, day, count) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(principal, pool) DO UPDATE SET tokens = excluded.tokens, updated = excluded.updated, day = excluded.day, count = excluded.count`,
      principal, pool, tokens, now, today, count);
    return wait;
  }

  private async deliver(sub: Sub, e: EventRow): Promise<"ok" | "skip" | "gone" | string> {
    const body = JSON.stringify({ eventId: e.id, name: e.name, timestamp: iso(e.ts), data: JSON.parse(e.data), cursor: String(e.seq) });
    if (new TextEncoder().encode(body).length > 256 * 1024) return "skip";
    let msgId: string;
    if (this.principals.get(sub.principal)?.profile === "openai") msgId = e.id;
    else if (sub.msg_seq === e.seq && sub.msg_id) msgId = sub.msg_id;
    else {
      msgId = `msg_${randomHex(16)}`;
      this.q(`UPDATE subs SET msg_id = ?, msg_seq = ? WHERE id = ?`, msgId, e.seq, sub.id);
    }
    const now = this.now(), ts = Math.floor(now / 1000);
    const secrets = sub.old_secret && sub.old_until !== null && sub.old_until > now ? [sub.secret, sub.old_secret] : [sub.secret];
    const headers = this.headers(msgId, ts, await sign(secrets, msgId, ts, body), sub.id);
    if (sub.url === CANARY_URL) return this.receiveCanary(sub, headers, body);
    try {
      const res = await this.transport(sub.url, { headers, body });
      if (res.status >= 200 && res.status < 300) return "ok";
      if (res.status === 410) return "gone";
      if (res.status === 413) return "skip";
      return res.status >= 500 ? "http_5xx" : res.status >= 400 ? "http_4xx" : "http_3xx";
    } catch (err) {
      return /timeout|abort/i.test(String(err)) ? "timeout" : "connection_refused";
    }
  }

  // ---- 自分宛ての hub.canary ----
  private async receiveCanary(sub: Sub, headers: Record<string, string>, body: string): Promise<string> {
    const ok = await verifySignature(sub.secret, new Headers(headers), body, Math.floor(this.now() / 1000));
    if (!ok) return "challenge_failed";
    const sentAt = (JSON.parse(body) as { data: { sentAt: string } }).data.sentAt;
    this.setMeta("canary_seen", String(Date.parse(sentAt)));
    return "ok";
  }

  private async ensureCanary() {
    if (!this.types.has("hub.canary")) return;
    const exists = this.q(`SELECT id FROM subs WHERE internal = 1 AND name = 'hub.canary'`).length;
    if (!exists) {
      const secret = `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
      await this.upsert(HUB, "hub.canary", {}, CANARY_URL, secret, { cursor: null }, true);
    }
  }

  // ---- 自己点検 ----
  async selfCheck(): Promise<Health> {
    const now = this.now();
    await this.ensureCanary();
    this.prune();
    // 古いイベントを消す (連番が戻らないよう、最後の 1 件は残す)。
    this.q(`DELETE FROM events WHERE ts < ? AND seq < (SELECT MAX(seq) FROM events)`, now - this.config.retentionDays * 24 * 60 * MIN);
    this.q(`DELETE FROM verified WHERE at < ?`, now - this.config.verificationTtlMs);
    this.q(`DELETE FROM held WHERE expires < ?`, now);
    this.q(`DELETE FROM stats WHERE day < ?`, this.day(now - 30 * 24 * 60 * MIN));

    const problems: Problem[] = [];
    const add = (key: string, detail: string, since = now) => problems.push({ key, detail, since });

    // hub.canary: 1 時間ごとに自分宛てに流し、署名の確認まで通ったかを見る。
    if (this.types.has("hub.canary")) {
      const sent = Number(this.meta("canary_sent") ?? 0), seen = Number(this.meta("canary_seen") ?? 0);
      if (sent && seen < sent && now - sent > 15 * MIN) add("canary.not_delivered", "自分宛ての hub.canary が 15 分たっても届いていない", sent);
      if (!sent || now - sent >= this.config.canaryIntervalMs) {
        this.publish(HUB, "hub.canary", { sentAt: iso(now), nonce: randomHex(8) }, HUB);
        this.setMeta("canary_sent", String(now));
      }
    }

    // alarm が止まっていないか。
    const stalled = this.q<{ t: number }>(`SELECT MIN(next_at) AS t FROM subs WHERE next_at IS NOT NULL AND next_at < ? AND attempt = 0`, now - 5 * MIN)[0]?.t;
    if (stalled) add("alarm.stalled", "送るはずの時刻を 5 分過ぎても送っていない購読がある", stalled);

    for (const sub of this.q<Sub>(`SELECT * FROM subs WHERE internal = 0`)) {
      if (sub.failed_since !== null && now - sub.failed_since > 30 * MIN) {
        add(`delivery.failing:${sub.principal}:${sub.name}`, `受け口への配信が 30 分以上失敗している (${sub.last_error ?? "-"})`, sub.failed_since);
      }
      const first = this.pending(sub, 1)[0];
      if (first && now - first.ts > this.config.backlogAlertMs) {
        add(`backlog:${sub.principal}:${sub.name}`, "届けていないイベントが長く残っている", first.ts);
      }
    }

    const today = this.day(now);
    for (const p of this.config.principals) {
      for (const pool of ["normal", "alert"]) {
        if (this.meta(`rate_limited:${p.name}:${pool}`) === today) add(`rate_limited:${p.name}`, "今日の送る上限に当たった");
      }
    }

    for (const d of this.config.deadlines) {
      let day = today;
      if (now < this.localTime(day, d.dueAt)) day = this.day(now - 24 * 60 * MIN);
      if (d.activeFrom && day < d.activeFrom) continue;
      const from = this.localTime(day, d.windowStart), due = this.localTime(day, d.dueAt);
      const rows = this.q<{ data: string }>(`SELECT data FROM events WHERE name = ? AND source = ? AND ts >= ?`, d.name, d.source, from);
      const hit = rows.some((r) => {
        const data = JSON.parse(r.data) as Record<string, unknown>;
        return Object.entries(d.match ?? {}).every(([k, v]) => data[k] === v);
      });
      if (!hit) add(`deadline:${d.id}`, `${d.dueAt} までに来るはずの ${d.name} が来ていない`, due);
    }

    for (const e of this.config.expectedSubscriptions) {
      const seen = this.q(`SELECT 1 FROM seen WHERE principal = ? AND name = ?`, e.principal, e.name).length;
      const active = this.q(`SELECT 1 FROM subs WHERE principal = ? AND name = ? AND (expires IS NULL OR expires > ?)`, e.principal, e.name, now).length;
      if (seen && !active) add(`subscription.missing:${e.principal}:${e.name}`, "あるはずの購読が無いか期限切れ");
    }

    // 開いている警報との差を hub.alert.opened / closed として流す。
    const open = new Map(this.q<{ key: string; since: number; detail: string }>(`SELECT * FROM alerts`).map((a) => [a.key, a]));
    for (const pr of problems) {
      if (open.has(pr.key)) { pr.since = open.get(pr.key)!.since; continue; }
      this.q(`INSERT INTO alerts (key, since, detail) VALUES (?, ?, ?)`, pr.key, pr.since, pr.detail);
      if (this.types.has("hub.alert.opened")) this.publish(HUB, "hub.alert.opened", { alert: pr.key, since: iso(pr.since) });
    }
    for (const [key, a] of open) {
      if (problems.some((pr) => pr.key === key)) continue;
      this.q(`DELETE FROM alerts WHERE key = ?`, key);
      if (this.types.has("hub.alert.closed")) this.publish(HUB, "hub.alert.closed", { alert: key, since: iso(a.since) });
    }

    const todayStats: Record<string, Record<string, number>> = {};
    for (const r of this.q<{ principal: string; counter: string; value: number }>(`SELECT principal, counter, value FROM stats WHERE day = ?`, today)) {
      (todayStats[r.principal] ??= {})[r.counter] = r.value;
    }
    return {
      checkedAt: iso(now), ok: problems.length === 0,
      problems: problems.map((pr) => ({ key: pr.key, detail: pr.detail, since: iso(pr.since) })), today: todayStats,
    };
  }

  /** 購読と警報の一覧 (events_status ツール)。秘密と url の道は返さない。 */
  status(p: string, all: boolean) {
    const subs = this.q<Sub>(`SELECT * FROM subs WHERE internal = 0 ${all ? "" : "AND principal = ?"}`, ...(all ? [] : [p]));
    return {
      subscriptions: subs.map((s) => ({
        principal: s.principal, name: s.name, arguments: JSON.parse(s.args), host: safeHost(s.url),
        refreshBefore: s.expires === null ? null : iso(s.expires), cursor: String(s.last_seq), ...this.deliveryStatus(s),
      })),
      alerts: this.q<{ key: string; since: number }>(`SELECT key, since FROM alerts`).map((a) => ({ alert: a.key, since: iso(a.since) })),
      lastAlarm: this.meta("last_alarm") ? iso(Number(this.meta("last_alarm"))) : null,
      canary: { sent: this.meta("canary_sent") ? iso(Number(this.meta("canary_sent"))) : null, seen: this.meta("canary_seen") ? iso(Number(this.meta("canary_seen"))) : null },
      cursor: String(this.headSeq()),
      calls: this.callStats(p, all),
      waitingApproval: this.heldList().filter((h) => all || h.source === p)
        .map(({ requestId, name, to, createdAt, expiresAt, approveUrl }) => ({ requestId, name, to, createdAt, expiresAt, approveUrl })),
    };
  }

  /** 今日の入口ごとの呼び出しの数と、断った最後の 1 件。 */
  private callStats(p: string, all: boolean) {
    const out: Record<string, { today: Record<string, number>; lastError: unknown }> = {};
    const rows = this.q<{ principal: string; counter: string; value: number }>(
      `SELECT principal, counter, value FROM stats WHERE day = ? AND counter LIKE 'rpc:%' ${all ? "" : "AND principal = ?"}`,
      ...(all ? [this.day()] : [this.day(), p]));
    for (const r of rows) (out[r.principal] ??= { today: {}, lastError: null }).today[r.counter.slice(4)] = r.value;
    for (const name of all ? [...this.principals.keys()] : [p]) {
      const raw = this.meta(`last_rpc_error:${name}`);
      if (raw) (out[name] ??= { today: {}, lastError: null }).lastError = JSON.parse(raw);
    }
    return out;
  }
}

function safeHost(url: string): string {
  try { return new URL(url).hostname; } catch { return "-"; }
}
