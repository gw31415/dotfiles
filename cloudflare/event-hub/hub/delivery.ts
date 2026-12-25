import { CANARY_URL, ERR, HUB, iso, RpcError, type EventRow, type HubContext, type Sub } from "./context.ts";
import { canonicalJson, validate } from "./schema.ts";
import { randomHex, sign, verifySignature } from "./webhook.ts";
import type { Limits } from "./limits.ts";
import type { Requests } from "./requests.ts";
import type { Schedules } from "./schedules.ts";

export class Delivery {
  private readonly ctx: HubContext;
  private readonly limits: Limits;
  private readonly requests: Requests;
  private readonly schedules: Schedules;

  constructor(ctx: HubContext, limits: Limits, requests: Requests, schedules: Schedules) {
    this.ctx = ctx;
    this.limits = limits;
    this.requests = requests;
    this.schedules = schedules;
  }

  headers(msgId: string, ts: number, signature: string, subId: string): Record<string, string> {
    return {
      "content-type": "application/json", "webhook-id": msgId, "webhook-timestamp": String(ts),
      "webhook-signature": signature, "x-mcp-subscription-id": subId,
    };
  }

  // ---- 発行 ----
  publish(source: string, name: string, data: unknown, to?: string) {
    return this.emit(source, name, data, to, false);
  }

  emit(source: string, name: string, data: unknown, to: string | undefined, stamped: boolean) {
    const type = this.ctx.types.get(name);
    if (!type) throw new RpcError(ERR.notFound, "unknown event");
    if (source !== HUB) {
      const rule = this.ctx.principals.get(source)?.canPublish.find((r) => r.name === name);
      if (!rule) throw new RpcError(ERR.forbidden, "this sender may not publish this event");
      if (to !== undefined && !(rule.to ?? []).includes(to)) throw new RpcError(ERR.forbidden, "this recipient is not allowed");
    }
    if (to !== undefined && type.to === "forbidden") throw new RpcError(ERR.invalidParams, "this event takes no recipient");
    if (to === undefined && type.to === "required") throw new RpcError(ERR.invalidParams, "this event needs a recipient");
    if (to !== undefined && to !== HUB && !this.ctx.principals.has(to)) throw new RpcError(ERR.invalidParams, "unknown recipient");
    if (type.request && !stamped && source !== HUB) {
      this.requests.checkRequest(type, data);
      const requestId = `req_${randomHex(12)}`;
      const res = this.emit(source, name, { ...(data as object), requestId, requestedAt: iso(this.ctx.now()) }, to, true) as { eventId: string; cursor: string };
      return { requestId, ...res };
    }
    const errors = validate(type.payloadSchema, data);
    if (errors.length) throw new RpcError(ERR.invalidParams, "data does not match the event's payloadSchema", { errors });

    const now = this.ctx.now();
    let dedupe: string | null = null;
    if (type.dedupe) {
      const d = data as Record<string, unknown>;
      dedupe = canonicalJson([name, to ?? null, ...type.dedupe.keys.map((k) => d[k] ?? null)]);
      const n = this.ctx.q<{ n: number }>(`SELECT COUNT(*) AS n FROM events WHERE dedupe = ? AND ts > ? AND superseded = 0`,
        dedupe, now - type.dedupe.windowMs)[0]!.n;
      this.ctx.q(`UPDATE events SET superseded = 1 WHERE dedupe = ? AND ts > ? AND superseded = 0`, dedupe, now - type.dedupe.windowMs);
      this.limits.count(source, "deduped", n);
    }
    const id = `evt_${randomHex(16)}`;
    this.ctx.q(`INSERT INTO events (id, name, ts, data, source, recipient, dedupe) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, name, now, JSON.stringify(data), source, to ?? null, dedupe);
    const seq = this.headSeq();
    this.limits.count(source, "published");
    this.requests.notify();
    for (const s of this.ctx.q<{ id: string }>(`SELECT id FROM subs WHERE name = ?`, name)) this.wake(s.id);
    if (to !== undefined && this.ctx.principals.get(to)?.socket && this.ctx.readable(to, name)) {
      const rid = (data as Record<string, unknown>).requestId;
      this.ctx.q(`INSERT INTO jobs (principal, event_id, request_id, state, created, updated) VALUES (?, ?, ?, 'pending', ?, ?)`,
        to, id, typeof rid === "string" ? rid : null, now, now);
    }
    return { eventId: id, cursor: String(seq) };
  }

  // ---- events_recent ----
  recent(p: string, args: Record<string, unknown>) {
    const pr = this.ctx.principals.get(p);
    if (!pr) throw new RpcError(ERR.forbidden, "unknown reader");
    const name = args.name, afterRaw = args.after, limitRaw = args.limit ?? 20;
    if (name !== undefined && (typeof name !== "string" || !this.ctx.readable(p, name))) throw new RpcError(ERR.forbidden, "this reader may not read this event");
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
    const rows = this.ctx.q<EventRow>(`SELECT seq, id, name, ts, data, source, recipient FROM events WHERE ${where.join(" AND ")}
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

  headSeq(): number {
    // 古いイベントを消すときも最後の 1 件は残すので、MAX(seq) が戻ることはない。
    return this.ctx.q<{ s: number | null }>(`SELECT MAX(seq) AS s FROM events`)[0]?.s ?? 0;
  }
  oldestSeq(): number | null {
    return this.ctx.q<{ s: number | null }>(`SELECT MIN(seq) AS s FROM events`)[0]?.s ?? null;
  }

  /** 未配信があれば、その購読の次の送る時刻を決める (今すぐが既定)。 */
  wake(subId: string) {
    const sub = this.ctx.q<Sub>(`SELECT * FROM subs WHERE id = ?`, subId)[0];
    if (!sub || sub.next_at !== null) return;
    if (this.pending(sub, 1).length) this.ctx.q(`UPDATE subs SET next_at = ? WHERE id = ?`, this.ctx.now(), subId);
  }

  private matches(sub: Sub, e: EventRow): boolean {
    if (e.recipient !== null && e.recipient !== sub.principal) return false;
    if (!sub.internal && e.source === sub.principal) return false; // 自分の出した合図で自分を起こさない
    if (sub.internal && e.recipient !== HUB) return false;
    if (this.ctx.types.get(e.name)?.request && this.requests.cancelledAt(e.data) !== null) return false; // 届ける前に取り消した依頼
    const keys = this.ctx.types.get(sub.name)?.filterKeys ?? [];
    const args = JSON.parse(sub.args) as Record<string, unknown>, data = JSON.parse(e.data) as Record<string, unknown>;
    return keys.every((k) => args[k] === undefined || args[k] === data[k]);
  }

  pending(sub: Sub, limit: number): EventRow[] {
    const out: EventRow[] = [];
    let after = sub.last_seq;
    while (out.length < limit) {
      const rows = this.ctx.q<EventRow>(`SELECT seq, id, name, ts, data, source, recipient FROM events
        WHERE name = ? AND seq > ? AND superseded = 0 ORDER BY seq LIMIT 100`, sub.name, after);
      if (!rows.length) break;
      for (const r of rows) if (this.matches(sub, r) && out.length < limit) out.push(r);
      after = rows[rows.length - 1]!.seq;
    }
    return out;
  }

  /** 設定で読めなくなった種類の購読を消す (canRead から外すと、ハブの側から購読を止められる)。 */
  prune() {
    for (const s of this.ctx.q<{ id: string; principal: string; name: string }>(`SELECT id, principal, name FROM subs WHERE internal = 0`)) {
      if (!this.ctx.readable(s.principal, s.name)) {
        this.ctx.q(`DELETE FROM subs WHERE id = ?`, s.id);
        this.limits.count(s.principal, "pruned");
      }
    }
  }

  nextDue(): number | null {
    const normal=this.ctx.q<{ t: number | null }>(`SELECT MIN(next_at) AS t FROM subs WHERE next_at IS NOT NULL`)[0]?.t ?? null;
    const all = [normal, this.ctx.board.due(), this.schedules.nextSchedule()].filter((t): t is number => t !== null);
    return all.length ? Math.min(...all) : null;
  }

  // ---- 配信 ----
  async runDue(): Promise<number | null> {
    const now = this.ctx.now();
    this.ctx.board.expire()
    this.schedules.runSchedules();
    this.ctx.setMeta("last_alarm", String(now));
    this.ctx.q(`DELETE FROM subs WHERE expires IS NOT NULL AND expires < ?`, now);
    this.prune();
    const flushed = new Set<string>();
    const due = this.ctx.q<Sub>(`SELECT * FROM subs WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at`, now);
    for (const sub of due) await this.flush(sub, flushed);
    return this.nextDue();
  }

  private async flush(sub: Sub, flushed: Set<string>) {
    const events = this.pending(sub, 50);
    if (!events.length) { this.ctx.q(`UPDATE subs SET next_at = NULL WHERE id = ?`, sub.id); return; }
    const p = this.ctx.principals.get(sub.principal);
    const pool = this.ctx.types.get(sub.name)?.alert ? "alert" : "normal";
    const key = `${sub.principal}:${pool}`;
    const now = this.ctx.now();
    if (!sub.internal && sub.attempt === 0 && !flushed.has(key)) {
      // 続けて来たときは、前に送ってから batchWindowMs たつまで待って 1 度に送る。
      const last = this.ctx.q<{ last_send: number }>(`SELECT last_send FROM sends WHERE principal = ?`, sub.principal)[0]?.last_send;
      if (last !== undefined && now - last < this.ctx.config.batchWindowMs && events[0]!.ts > last) {
        this.ctx.q(`UPDATE subs SET next_at = ? WHERE id = ?`, last + this.ctx.config.batchWindowMs, sub.id);
        return;
      }
      if (p?.limits) {
        const wait = this.limits.take(sub.principal, pool, p.limits);
        if (wait !== 0) {
          this.limits.count(sub.principal, "limited");
          this.ctx.q(`UPDATE subs SET next_at = ? WHERE id = ?`, now + wait, sub.id);
          return;
        }
      }
      flushed.add(key);
    }
    let sent = 0;
    for (const e of events) {
      const r = await this.deliver(sub, e);
      const t = this.ctx.now();
      if (r === "ok" || r === "skip") {
        this.ctx.q(`UPDATE subs SET last_seq = ?, attempt = 0, msg_id = NULL, msg_seq = NULL, failed_since = NULL,
          last_error = ?, last_delivery = CASE WHEN ? THEN ? ELSE last_delivery END WHERE id = ?`,
          e.seq, r === "skip" ? "http_413" : null, r === "ok" ? 1 : 0, t, sub.id);
        if (r === "ok" && e.name === "tasks.available") {
          this.ctx.sql.exec("INSERT OR IGNORE INTO task_delivery VALUES(?,?,?)",sub.principal,e.seq,t)
        }
        if (r === "ok") { sent++; if (this.ctx.types.get(e.name)?.request) this.requests.markRequest(JSON.parse(e.data) as Record<string, unknown>, "delivered", t); }
        continue;
      }
      if (r === "gone") { this.ctx.q(`DELETE FROM subs WHERE id = ?`, sub.id); return; }
      const cur = this.ctx.q<Sub>(`SELECT * FROM subs WHERE id = ?`, sub.id)[0]!;
      const attempt = cur.attempt + 1;
      const backoff = this.ctx.config.retryScheduleMs[Math.min(attempt - 1, this.ctx.config.retryScheduleMs.length - 1)]!;
      this.ctx.q(`UPDATE subs SET attempt = ?, next_at = ?, failed_since = COALESCE(failed_since, ?), last_error = ? WHERE id = ?`,
        attempt, t + backoff, t, r, sub.id);
      this.limits.count(sub.principal, "failed");
      break;
    }
    if (sent) {
      this.ctx.q(`INSERT INTO sends (principal, last_send) VALUES (?, ?) ON CONFLICT(principal) DO UPDATE SET last_send = excluded.last_send`,
        sub.principal, this.ctx.now());
      this.limits.count(sub.principal, "delivered", sent);
      if (sent > 1) this.limits.count(sub.principal, "batched", sent - 1);
    }
    const after = this.ctx.q<Sub>(`SELECT * FROM subs WHERE id = ?`, sub.id)[0];
    if (after && after.attempt === 0) {
      this.ctx.q(`UPDATE subs SET next_at = ? WHERE id = ?`, this.pending(after, 1).length ? this.ctx.now() : null, sub.id);
    }
  }

  private async deliver(sub: Sub, e: EventRow): Promise<"ok" | "skip" | "gone" | string> {
    const body = JSON.stringify({ eventId: e.id, name: e.name, timestamp: iso(e.ts), data: JSON.parse(e.data), cursor: String(e.seq) });
    if (new TextEncoder().encode(body).length > 256 * 1024) return "skip";
    let msgId: string;
    if (this.ctx.principals.get(sub.principal)?.profile === "openai") msgId = e.id;
    else if (sub.msg_seq === e.seq && sub.msg_id) msgId = sub.msg_id;
    else {
      msgId = `msg_${randomHex(16)}`;
      this.ctx.q(`UPDATE subs SET msg_id = ?, msg_seq = ? WHERE id = ?`, msgId, e.seq, sub.id);
    }
    const now = this.ctx.now(), ts = Math.floor(now / 1000);
    const secrets = sub.old_secret && sub.old_until !== null && sub.old_until > now ? [sub.secret, sub.old_secret] : [sub.secret];
    const headers = this.headers(msgId, ts, await sign(secrets, msgId, ts, body), sub.id);
    if (sub.url === CANARY_URL) return this.receiveCanary(sub, headers, body);
    try {
      const res = await this.ctx.transport(sub.url, { headers, body });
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
    const ok = await verifySignature(sub.secret, new Headers(headers), body, Math.floor(this.ctx.now() / 1000));
    if (!ok) return "challenge_failed";
    const sentAt = (JSON.parse(body) as { data: { sentAt: string } }).data.sentAt;
    this.ctx.setMeta("canary_seen", String(Date.parse(sentAt)));
    return "ok";
  }
}
