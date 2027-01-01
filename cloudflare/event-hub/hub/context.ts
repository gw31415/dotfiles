import { Board } from "./board.ts";
import { validateSchedules } from "./schedules.ts";
import { assertSchema } from "./schema.ts";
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
export const CANARY_URL = "internal:canary";

export interface Sub {
  id: string; principal: string; name: string; args: string; url: string; secret: string;
  old_secret: string | null; old_until: number | null; created: number; expires: number | null;
  last_seq: number; next_at: number | null; attempt: number; msg_id: string | null; msg_seq: number | null;
  failed_since: number | null; last_error: string | null; last_delivery: number | null; internal: number;
}
export interface EventRow { seq: number; id: string; name: string; ts: number; data: string; source: string; recipient: string | null }

export interface Problem { key: string; detail: string; since: number }
export interface Health {
  checkedAt: string;
  ok: boolean;
  problems: { key: string; detail: string; since: string }[];
  today: Record<string, Record<string, number>>;
}

export const iso = (ms: number) => new Date(ms).toISOString();
export const MIN = 60_000;

export function safeHost(url: string): string {
  try { return new URL(url).hostname; } catch { return "-"; }
}

export class HubContext {
  readonly board: Board;
  private readonly declined = new Map<string, number>();
  readonly config: HubConfig;
  readonly sql: SqlLike;
  /** いま動いている Worker の版。入れ替えが Durable Object まで届いたかを見る。 */
  readonly version: string | undefined;
  readonly now: () => number;
  readonly transport: Transport;
  readonly types: Map<string, EventType>;
  readonly principals: Map<string, Principal>;

  constructor(sql: SqlLike, config: HubConfig, opts: { transport: Transport; now?: () => number; version?: string }, notice: (capability: string) => unknown) {
    this.sql = sql;
    this.version = opts.version;
    this.config = config;
    this.transport = opts.transport;
    this.now = opts.now ?? (() => Date.now());
    this.types = new Map(config.eventTypes.map((t) => [t.name, t]));
    this.principals = new Map(config.principals.map((p) => [p.name, p]));
    for (const t of config.eventTypes) { assertSchema(t.inputSchema, `${t.name}.input`); assertSchema(t.payloadSchema, `${t.name}.payload`); }
    validateSchedules(config, this.principals);
    this.init();
    // 受け手 1 つだけが取りに来る capability (socket の受け手の名前)。確認を本人に回す依頼を、登録で断るのに使う。
    this.board = new Board(sql, this.now, notice, () => this.notify(), new Set(config.principals.filter((p) => p.socket).map((p) => p.name)));
  }

  /** 何かが変わるのを待っている呼び出し (tasks_status の waitSeconds)。 */
  private readonly waiters = new Set<() => void>();
  notify() {
    const ws = [...this.waiters];
    this.waiters.clear();
    for (const w of ws) w();
  }
  changed(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => { if (timer !== null) clearTimeout(timer); this.waiters.delete(done); resolve(); };
      timer = setTimeout(done, Math.max(0, ms));
      this.waiters.add(done);
    });
  }

  offer(p: string) {
    return (this.declined.get(p) ?? 0) <= this.now() && this.board.available(p, null);
  }

  decline(p: string) {
    this.declined.set(p, this.now() + 60_000);
  }

  q<T = Record<string, unknown>>(query: string, ...b: unknown[]): T[] {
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
    this.q(`CREATE TABLE IF NOT EXISTS stats (day TEXT NOT NULL, principal TEXT NOT NULL, counter TEXT NOT NULL, value INTEGER NOT NULL,
      PRIMARY KEY (day, principal, counter))`);
  }

  // ---- 小物 ----
  meta(key: string): string | null {
    return this.q<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, key)[0]?.value ?? null;
  }
  setMeta(key: string, value: string) {
    this.q(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value);
  }
  day(ms = this.now()): string {
    return new Date(ms + this.config.timeZoneOffsetMinutes * MIN).toISOString().slice(0, 10);
  }
  localTime(day: string, hhmm: string): number {
    return Date.parse(`${day}T${hhmm}:00Z`) - this.config.timeZoneOffsetMinutes * MIN;
  }

  readable(p: string, name: string): boolean {
    if (p === HUB) return name === "hub.canary";
    return this.principals.get(p)?.canRead.includes(name) ?? false;
  }
}
