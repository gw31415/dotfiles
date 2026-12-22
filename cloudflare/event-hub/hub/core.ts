// ハブの本体。Durable Object の SQLite (と同じ形の exec を持つもの) の上で動く。
// 受け手・出し手・種類・上限は HubConfig から受け取り、ここには環境に依存する値を置かない。
import { assertSchema, canonicalJson, validate } from "./schema.ts";
import { checkCallbackUrl, constantTimeEqual, parseSecret, randomHex, sha256Hex, sign, verifySignature } from "./webhook.ts";
import type { EventType, HubConfig, Principal, Schedule } from "./types.ts";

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
const DAY = 24 * 60 * MIN;
/** 定期実行の時刻を過ぎてからでも出す長さ。これより遅れた回は飛ばす (設定を足した日に、過ぎた時刻の分を出さない)。 */
const SCHEDULE_GRACE_MS = 60 * MIN;

import {Board} from "./board.ts";
export class Hub {
  readonly board:Board;
  private declined=new Map<string,number>();
  offer(p:string) {
    return (this.declined.get(p)??0)<=this.now() && this.board.available(p,null)
  }
  decline(p:string){this.declined.set(p,this.now()+60_000)}

  readonly config: HubConfig;
  private sql: SqlLike;
  private now: () => number;
  private transport: Transport;
  private types: Map<string, EventType>;
  private principals: Map<string, Principal>;
  /** 依頼の状態が変わるのを待っている呼び出し (requests_status の waitSeconds)。 */
  private waiters = new Set<() => void>();

  constructor(sql: SqlLike, config: HubConfig, opts: { transport: Transport; now?: () => number }) {
    this.sql = sql;
    this.config = config;
    this.transport = opts.transport;
    this.now = opts.now ?? (() => Date.now());
    this.types = new Map(config.eventTypes.map((t) => [t.name, t]));
    this.principals = new Map(config.principals.map((p) => [p.name, p]));
    for (const t of config.eventTypes) { assertSchema(t.inputSchema, `${t.name}.input`); assertSchema(t.payloadSchema, `${t.name}.payload`); }
    const ids = new Set<string>();
    for (const s of config.schedules ?? []) {
      if (ids.has(s.id)) throw new Error(`schedule ${s.id}: duplicate id`);
      ids.add(s.id);
      if (!this.principals.has(s.source)) throw new Error(`schedule ${s.id}: unknown source ${s.source}`);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.at)) throw new Error(`schedule ${s.id}: invalid time ${s.at}`);
      for (const day of [s.activeFrom, s.activeUntil]) {
        if (day === undefined) continue;
        const date = new Date(`${day}T00:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day)
          throw new Error(`schedule ${s.id}: invalid date ${day}`);
      }
      if (s.activeFrom && s.activeUntil && s.activeFrom > s.activeUntil)
        throw new Error(`schedule ${s.id}: reversed date range`);
      if (s.weekdays?.some((day) => !Number.isInteger(day) || day < 0 || day > 6))
        throw new Error(`schedule ${s.id}: invalid weekday`);
      if (!s.task.title.trim() || s.task.title.length > 80 || !s.task.body.trim() || s.task.body.length > 4000) throw new Error(`schedule ${s.id}: invalid task`);
    }
    this.init();

    this.board=new Board(sql,this.now,capability=>{
      if(this.types.has("tasks.available")) return this.publish(HUB,"tasks.available",{capability}).cursor
    });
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
    this.q(`DROP TABLE IF EXISTS held`); // 12/16 にやめた承認待ちの表
    // socket の受け手に渡す依頼。state は pending (まだ受け手が持っていない)・accepted (受け手が預かった)・finished。
    this.q(`CREATE TABLE IF NOT EXISTS jobs (principal TEXT NOT NULL, event_id TEXT NOT NULL, request_id TEXT, state TEXT NOT NULL,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (principal, event_id))`);
    this.q(`CREATE TABLE IF NOT EXISTS stats (day TEXT NOT NULL, principal TEXT NOT NULL, counter TEXT NOT NULL, value INTEGER NOT NULL,
      PRIMARY KEY (day, principal, counter))`);
    // 依頼の届いた時刻と取り消した時刻 (依頼の状態の道具が読む)。依頼そのものと返事は events にある。
    this.q(`CREATE TABLE IF NOT EXISTS request_marks (request_id TEXT PRIMARY KEY, delivered INTEGER, cancelled INTEGER)`);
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
  /** 出し手が出す。request の種類はハブが requestId と requestedAt を付けて { requestId, eventId, cursor } を返す。 */
  publish(source: string, name: string, data: unknown, to?: string) {
    return this.emit(source, name, data, to, false);
  }

  private emit(source: string, name: string, data: unknown, to: string | undefined, stamped: boolean) {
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
    if (type.request && !stamped && source !== HUB) {
      this.checkRequest(type, data);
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
    this.notify();
    for (const s of this.q<{ id: string }>(`SELECT id FROM subs WHERE name = ?`, name)) this.wake(s.id);
    if (to !== undefined && this.principals.get(to)?.socket && this.readable(to, name)) {
      const rid = (data as Record<string, unknown>).requestId;
      this.q(`INSERT INTO jobs (principal, event_id, request_id, state, created, updated) VALUES (?, ?, ?, 'pending', ?, ?)`,
        to, id, typeof rid === "string" ? rid : null, now, now);
    }
    return { eventId: id, cursor: String(seq) };
  }

  // ---- socket の受け手 (Principal.socket) ----
  /** 終わっていない依頼を持つ socket の受け手。 */
  socketWanted(): string[] {
    const wanted=new Set(this.q<{ principal: string }>(`SELECT DISTINCT principal FROM jobs WHERE state != 'finished'`).map(r=>r.principal))
    for(const p of this.principals.values()) if(p.socket && (this.board.active(p.name).length || this.offer(p.name))) wanted.add(p.name)
    return [...wanted]
  }
  /** 受け手にまだ渡し終えていない依頼 (古い順)。消えたイベントの依頼は捨てる。 */
  openJobs(p: string): { eventId: string; name: string; data: unknown; state: string }[] {
    const rows = this.q<{ event_id: string; state: string; name: string | null; data: string | null }>(
      `SELECT j.event_id, j.state, e.name, e.data FROM jobs j LEFT JOIN events e ON e.id = j.event_id
       WHERE j.principal = ? AND j.state != 'finished' ORDER BY j.created`, p);
    const out = [];
    for (const r of rows) {
      if (r.name === null || r.data === null) { this.q(`DELETE FROM jobs WHERE principal = ? AND event_id = ?`, p, r.event_id); continue; }
      out.push({ eventId: r.event_id, name: r.name, data: JSON.parse(r.data) as unknown, state: r.state });
    }
    for(const data of this.board.active(p)) out.push({eventId:data.requestId,name:"tasks.claimed",data,state:"pending"})
    return out;
  }
  /** 受け手が依頼を預かった。 */
  jobAccepted(p: string, requestId: string) {
    this.q(`UPDATE jobs SET state = 'accepted', updated = ? WHERE principal = ? AND request_id = ? AND state = 'pending'`, this.now(), p, requestId);
    this.markRequest({ requestId }, "delivered", this.now());
  }
  /**
   * 受け手から返事が来た。この受け手を出し手として出し、依頼を終わりにする。同じ requestId の返事が
   * もう出ていれば出し直さない (つなぎ直したときの送り直し)。返事の requestId を返す (ack に使う)。
   */
  socketResult(p: string, name: string, data: unknown): string {
    const rid = (data as Record<string, unknown> | null)?.requestId;
    if (typeof rid !== "string") throw new RpcError(ERR.invalidParams, "result needs a requestId");
    if(/^req_[a-f0-9]{48}$/.test(rid)) {
      this.board.finish(p,data as Record<string,unknown>)
      return rid
    }
    const dup = this.q(`SELECT 1 FROM events WHERE name = ? AND source = ? AND json_extract(data, '$.requestId') = ?`, name, p, rid).length;
    if (!dup) this.publish(p, name, data);
    this.q(`UPDATE jobs SET state = 'finished', updated = ? WHERE principal = ? AND request_id = ?`, this.now(), p, rid);
    return rid;
  }
  /** 受け手のおかしな行など、つながりは保ったままの問題を残す。 */
  noteSocketError(p: string, error: string) {
    this.setMeta(`socket_error:${p}`, JSON.stringify({ at: iso(this.now()), error }));
  }
  /** つながり具合を残す (点検と events_status に出る)。 */
  noteSocket(p: string, up: boolean, error?: string) {
    const now = this.now();
    if (up) { this.setMeta(`socket_up:${p}`, String(now)); this.q(`DELETE FROM meta WHERE key = ?`, `socket_down:${p}`); }
    else {
      if (this.meta(`socket_down:${p}`) === null) this.setMeta(`socket_down:${p}`, String(now));
      if (error) this.setMeta(`socket_error:${p}`, JSON.stringify({ at: iso(now), error }));
      this.count(p, "socket_failed");
    }
  }

  // ---- 依頼 ----
  /** 依頼の data を、ハブが付ける 2 つを仮に足して確かめる。出し手が付けてきたら断る。 */
  private checkRequest(type: EventType, data: unknown) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new RpcError(ERR.invalidParams, "data must be an object");
    if ("requestId" in data || "requestedAt" in data) throw new RpcError(ERR.invalidParams, "requestId と requestedAt はハブが付ける");
    const errors = validate(type.payloadSchema, { ...data, requestId: `req_${"0".repeat(24)}`, requestedAt: iso(this.now()) });
    if (errors.length) throw new RpcError(ERR.invalidParams, "data does not match the event's payloadSchema", { errors });
  }

  // ---- 依頼の状態・結果・取り消し (requests_*) ----
  /** 依頼の状態が変わったかもしれないことを、待っている呼び出しに知らせる。 */
  private notify() {
    const ws = [...this.waiters];
    this.waiters.clear();
    for (const w of ws) w();
  }
  /** 何かが変わるか ms たつまで待つ (Durable Object の中で、次の出来事を待つあいだ他の呼び出しを止めない)。 */
  changed(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => { if (timer !== null) clearTimeout(timer); this.waiters.delete(done); resolve(); };
      timer = setTimeout(done, Math.max(0, ms));
      this.waiters.add(done);
    });
  }
  private markRequest(data: Record<string, unknown>, col: "delivered" | "cancelled", at: number) {
    const rid = data.requestId;
    if (typeof rid !== "string") return;
    this.q(`INSERT INTO request_marks (request_id, ${col}) VALUES (?, ?)
      ON CONFLICT(request_id) DO UPDATE SET ${col} = COALESCE(${col}, excluded.${col})`, rid, at);
    this.notify();
  }
  private cancelledAt(data: string): number | null {
    const rid = (JSON.parse(data) as Record<string, unknown>).requestId;
    if (typeof rid !== "string") return null;
    return this.q<{ c: number | null }>(`SELECT cancelled AS c FROM request_marks WHERE request_id = ?`, rid)[0]?.c ?? null;
  }
  /** 依頼の道具を使える入口か (依頼の種類を出せる入口)。 */
  canRequest(p: string): boolean {
    return this.principals.get(p)?.canPublish.some((r) => this.types.get(r.name)?.request) ?? false;
  }
  /** requestId の依頼と返事を探す。出し手か管理の入口でなければ見つからない扱い。 */
  private findRequest(p: string, requestId: unknown) {
    if (typeof requestId !== "string" || !/^req_[a-f0-9]{8,64}$/.test(requestId)) throw new RpcError(ERR.invalidParams, "requestId は req_ で始まる受付番号");
    const names = this.config.eventTypes.filter((t) => t.request).map((t) => t.name);
    if (!names.length) throw new RpcError(ERR.notFound, "unknown request");
    const req = this.q<EventRow>(`SELECT seq, id, name, ts, data, source, recipient FROM events
      WHERE name IN (${names.map(() => "?").join(", ")}) AND json_extract(data, '$.requestId') = ? ORDER BY seq LIMIT 1`, ...names, requestId)[0];
    if (!req || (req.source !== p && !this.principals.get(p)?.admin)) {
      throw new RpcError(ERR.notFound, `受付番号 ${requestId} の依頼が無い (${this.config.retentionDays} 日より前のものは消える)`);
    }
    const type = this.types.get(req.name)!;
    const reply = type.reply === undefined ? undefined : this.q<EventRow>(`SELECT seq, id, name, ts, data, source, recipient FROM events
      WHERE name = ? AND json_extract(data, '$.requestId') = ? ORDER BY seq LIMIT 1`, type.reply, requestId)[0];
    const marks = this.q<{ delivered: number | null; cancelled: number | null }>(
      `SELECT delivered, cancelled FROM request_marks WHERE request_id = ?`, requestId)[0];
    const to = req.recipient;
    const socket = to !== null && !!this.principals.get(to)?.socket;
    const job = socket ? this.q<{ state: string }>(`SELECT state FROM jobs WHERE principal = ? AND event_id = ?`, to, req.id)[0] : undefined;
    // 届いた時刻を記録する前に出した依頼は、受け手の購読の位置から届いたかだけを見る。
    const sub = !socket && to !== null ? this.q<{ last_seq: number }>(
      `SELECT MAX(last_seq) AS last_seq FROM subs WHERE principal = ? AND name = ? AND internal = 0`, to, req.name)[0] : undefined;
    const delivered = marks?.delivered != null || job?.state === "accepted" || (sub?.last_seq != null && sub.last_seq >= req.seq);
    const listening = socket || (sub?.last_seq != null);
    return { req, type, reply, delivered, deliveredAt: marks?.delivered ?? null, cancelledAt: marks?.cancelled ?? null, socket, listening };
  }

  /**
   * 依頼の状態。state は waiting (まだ受け手に届いていない)・working (届いた、返事はまだ)・done・failed (返事の result)・
   * cancelled (取り消した)。lastNoticeAt は出した・届いた・返事・取り消しのうち最後の時刻。
   */
  requestStatus(p: string, requestId: unknown) {
    const f = this.findRequest(p, requestId);
    const replyData = f.reply ? JSON.parse(f.reply.data) as Record<string, unknown> : null;
    const state = f.cancelledAt !== null ? "cancelled"
      : replyData ? (replyData.result === "failed" ? "failed" : "done")
      : f.delivered ? "working" : "waiting";
    const times = [f.req.ts, f.deliveredAt, f.reply?.ts ?? null, f.cancelledAt].filter((t): t is number => t !== null);
    return {
      requestId, name: f.req.name, to: f.req.recipient, state,
      requestedAt: iso(f.req.ts),
      deliveredAt: f.deliveredAt === null ? null : iso(f.deliveredAt),
      finishedAt: f.reply ? iso(f.reply.ts) : null,
      cancelledAt: f.cancelledAt === null ? null : iso(f.cancelledAt),
      lastNoticeAt: iso(Math.max(...times)),
      // 受け手が購読していない (webhook の受け手) と、待ちのまま届かない。
      listening: f.listening,
    };
  }

  /** 依頼の返事 (返事の種類の data)。まだ無ければ result は null。 */
  requestResult(p: string, requestId: unknown) {
    const f = this.findRequest(p, requestId);
    const status = this.requestStatus(p, requestId);
    return { requestId, state: status.state, name: f.reply?.name ?? f.type.reply ?? null, result: f.reply ? JSON.parse(f.reply.data) as unknown : null };
  }

  /**
   * 依頼を取り消す。届ける前ならハブが届けるのをやめる。届いた後は、種類に cancel があればそれを受け手に出す
   * (止めるかは受け手しだい)。socket の受け手が預かった後と、終わった依頼は取り消せない。
   */
  cancelRequest(p: string, requestId: unknown) {
    const before = this.requestStatus(p, requestId);
    if (before.state === "done" || before.state === "failed" || before.state === "cancelled") {
      return { requestId, cancelled: false, state: before.state, note: "もう終わっている依頼なので、何もしていない" };
    }
    const f = this.findRequest(p, requestId);
    const now = this.now();
    if (before.state === "waiting") {
      this.markRequest(JSON.parse(f.req.data) as Record<string, unknown>, "cancelled", now);
      if (f.socket) this.q(`UPDATE jobs SET state = 'finished', updated = ? WHERE principal = ? AND event_id = ?`, now, f.req.recipient, f.req.id);
      return { requestId, cancelled: true, state: "cancelled", note: "受け手に届ける前だったので、届けるのをやめた" };
    }
    if (f.socket || !f.type.cancel || f.req.recipient === null) {
      throw new RpcError(ERR.unsupported, `${f.req.recipient ?? "受け手"} は作業を始めた依頼を止められない。返事を待つ`);
    }
    this.markRequest(JSON.parse(f.req.data) as Record<string, unknown>, "cancelled", now);
    this.emit(HUB, f.type.cancel, { requestId, cancelledAt: iso(now) }, f.req.recipient, true);
    return { requestId, cancelled: true, state: "cancelled",
      note: `届いた後だったので、${f.req.recipient} に取り消し (${f.type.cancel}) を送った。止まるかは受け手しだいで、返事が来れば requests_result で読める` };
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
    if (this.types.get(e.name)?.request && this.cancelledAt(e.data) !== null) return false; // 届ける前に取り消した依頼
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
    const normal=this.q<{ t: number | null }>(`SELECT MIN(next_at) AS t FROM subs WHERE next_at IS NOT NULL`)[0]?.t ?? null;
    const all = [normal, this.board.due(), this.nextSchedule()].filter((t): t is number => t !== null);
    return all.length ? Math.min(...all) : null;
  }

  // ---- 定期実行 ----
  private scheduledOn(s: Schedule, day: string): boolean {
    if (s.activeFrom && day < s.activeFrom) return false;
    if (s.activeUntil && day > s.activeUntil) return false;
    return !s.weekdays || s.weekdays.includes(new Date(`${day}T00:00:00Z`).getUTCDay());
  }
  /** まだ済んでいない回のうち、いちばん早い時刻。遅れすぎた回は数えない。 */
  private nextRun(s: Schedule): { day: string; at: number } | null {
    const now = this.now(), last = this.meta(`schedule_day:${s.id}`) ?? "";
    const yesterday = this.day(now - DAY), from = s.activeFrom && s.activeFrom > yesterday ? s.activeFrom : yesterday;
    for (let i = 0; i <= 8; i++) {
      const day = this.day(this.localTime(from, s.at) + i * DAY), at = this.localTime(day, s.at);
      if (day > last && this.scheduledOn(s, day) && now - at < SCHEDULE_GRACE_MS) return { day, at };
    }
    return null;
  }
  private nextSchedule(): number | null {
    const times = (this.config.schedules ?? []).map((s) => this.nextRun(s)?.at).filter((t): t is number => t !== undefined);
    return times.length ? Math.min(...times) : null;
  }
  /**
   * 時刻の来た定期実行を 1 回ずつ出す。前の回がまだ作業中なら今回は飛ばす。前の回を誰も取っていなければ
   * 取り消して今回の分に替える (溜めない)。
   */
  private runSchedules() {
    for (const s of this.config.schedules ?? []) {
      const run = this.nextRun(s);
      if (!run || run.at > this.now()) continue;
      const prev = this.scheduleTask(s);
      if (prev?.state !== "working") {
        // 受け付けてから済みの印を付ける。途中で落ちても、同じ key なのでやり直しは 1 件にまとまる。
        const { taskId } = this.board.submit(s.source, { ...s.task, key: `schedule:${s.id}:${run.day}` });
        if (prev?.state === "waiting" && prev.taskId !== taskId) this.board.status(s.source, prev.taskId, true);
        this.setMeta(`schedule_task:${s.id}`, taskId);
      }
      this.setMeta(`schedule_day:${s.id}`, run.day);
    }
  }
  /** この定期実行が最後に出した作業。保存の期限で消えていれば null。 */
  private scheduleTask(s: Schedule) {
    const id = this.meta(`schedule_task:${s.id}`);
    if (!id) return null;
    try { return this.board.status(s.source, id); } catch (e) {
      if ((e as Error).message === "unknown task") return null;
      throw e;
    }
  }

  // ---- 配信 ----
  async runDue(): Promise<number | null> {
    const now = this.now();
    this.board.expire()
    this.runSchedules();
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
        if (r === "ok" && e.name === "tasks.available") {
          this.sql.exec("INSERT OR IGNORE INTO task_delivery VALUES(?,?,?)",sub.principal,e.seq,t)
        }
        if (r === "ok") { sent++; if (this.types.get(e.name)?.request) this.markRequest(JSON.parse(e.data) as Record<string, unknown>, "delivered", t); }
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
    this.sql.exec("DELETE FROM task_delivery WHERE ts<?",now-this.config.retentionDays*24*60*MIN)
    this.board.prune(now-this.config.retentionDays*24*60*MIN)
    this.q(`DELETE FROM events WHERE ts < ? AND seq < (SELECT MAX(seq) FROM events)`, now - this.config.retentionDays * 24 * 60 * MIN);
    this.q(`DELETE FROM verified WHERE at < ?`, now - this.config.verificationTtlMs);
    this.q(`DELETE FROM request_marks WHERE COALESCE(cancelled, delivered, 0) < ?`, now - this.config.retentionDays * 24 * 60 * MIN);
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

    // socket の受け手: 終わらない依頼は 1 日で捨て、依頼があるのに 10 分以上つながらなければ異常。
    this.q(`DELETE FROM jobs WHERE (state = 'finished' AND updated < ?) OR created < ?`, now - 24 * 60 * MIN, now - 24 * 60 * MIN);
    for (const p of this.socketWanted()) {
      const down = Number(this.meta(`socket_down:${p}`) ?? 0);
      if (down && now - down > 10 * MIN) add(`socket.down:${p}`, "依頼があるのに受け手に 10 分以上つながらない", down);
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
    // 監査で再配信を起動しない。期限処理は定期処理と作業取得時に行う。
    const subs = this.q<Sub>(`SELECT * FROM subs WHERE internal = 0 ${all ? "" : "AND principal = ?"}`, ...(all ? [] : [p]));
    return {
      taskDeliveries:this.q("SELECT CAST(seq AS TEXT) AS cursor,ts FROM task_delivery WHERE agent=? ORDER BY ts DESC,seq DESC LIMIT 40",p),
      taskTrace:this.board.trace(p),
      harnessEvaluation:this.board.evaluation.report(this.now(),all?null:p),
      subscriptions: subs.map((s) => ({
        principal: s.principal, name: s.name, arguments: JSON.parse(s.args), host: safeHost(s.url),
        refreshBefore: s.expires === null ? null : iso(s.expires), cursor: String(s.last_seq), ...this.deliveryStatus(s),
      })),
      alerts: this.q<{ key: string; since: number }>(`SELECT key, since FROM alerts`).map((a) => ({ alert: a.key, since: iso(a.since) })),
      schedules: (this.config.schedules ?? []).filter((s) => all || s.source === p).map((s) => {
        const next = this.nextRun(s);
        return { id: s.id, at: s.at, next: next ? iso(next.at) : null, lastDay: this.meta(`schedule_day:${s.id}`),
          taskId: this.meta(`schedule_task:${s.id}`) };
      }),
      lastAlarm: this.meta("last_alarm") ? iso(Number(this.meta("last_alarm"))) : null,
      canary: { sent: this.meta("canary_sent") ? iso(Number(this.meta("canary_sent"))) : null, seen: this.meta("canary_seen") ? iso(Number(this.meta("canary_seen"))) : null },
      cursor: String(this.headSeq()),
      calls: this.callStats(p, all),
      sockets: this.config.principals.filter((x) => x.socket && (all || x.name === p)).map((x) => ({
        principal: x.name,
        openJobs: this.board.activeCount(x.name) + this.q<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE principal = ? AND state != 'finished'`, x.name)[0]!.n,
        lastUp: this.meta(`socket_up:${x.name}`) ? iso(Number(this.meta(`socket_up:${x.name}`))) : null,
        downSince: this.meta(`socket_down:${x.name}`) ? iso(Number(this.meta(`socket_down:${x.name}`))) : null,
        lastError: this.meta(`socket_error:${x.name}`) ? JSON.parse(this.meta(`socket_error:${x.name}`)!) as unknown : null,
      })),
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
