import { ERR, HUB, RpcError, iso, type EventRow, type HubContext } from "./context.ts";
import { validate } from "./schema.ts";
import type { EventType } from "./types.ts";
import type { Limits } from "./limits.ts";
import type { Delivery } from "./delivery.ts";

export class Requests {
  private readonly ctx: HubContext;
  private readonly limits: Limits;
  /** 依頼の状態が変わるのを待っている呼び出し (requests_status の waitSeconds)。 */
  private readonly waiters = new Set<() => void>();

  constructor(ctx: HubContext, limits: Limits) {
    this.ctx = ctx;
    this.limits = limits;
  }

  // ---- socket の受け手 (Principal.socket) ----
  /** 終わっていない依頼を持つ socket の受け手。 */
  socketWanted(): string[] {
    return this.ctx.q<{ principal: string }>(`SELECT DISTINCT principal FROM jobs WHERE state != 'finished'`).map((r) => r.principal);
  }
  /** 受け手にまだ渡し終えていない依頼 (古い順)。消えたイベントの依頼は捨てる。 */
  openJobs(p: string): { eventId: string; name: string; data: unknown; state: string }[] {
    const rows = this.ctx.q<{ event_id: string; state: string; name: string | null; data: string | null }>(
      `SELECT j.event_id, j.state, e.name, e.data FROM jobs j LEFT JOIN events e ON e.id = j.event_id
       WHERE j.principal = ? AND j.state != 'finished' ORDER BY j.created`, p);
    const out = [];
    for (const r of rows) {
      if (r.name === null || r.data === null) { this.ctx.q(`DELETE FROM jobs WHERE principal = ? AND event_id = ?`, p, r.event_id); continue; }
      out.push({ eventId: r.event_id, name: r.name, data: JSON.parse(r.data) as unknown, state: r.state });
    }
    return out;
  }
  /** 受け手が依頼を預かった。 */
  jobAccepted(p: string, requestId: string) {
    this.ctx.q(`UPDATE jobs SET state = 'accepted', updated = ? WHERE principal = ? AND request_id = ? AND state = 'pending'`, this.ctx.now(), p, requestId);
    this.markRequest({ requestId }, "delivered", this.ctx.now());
  }
  /**
   * 受け手から返事が来た。この受け手を出し手として出し、依頼を終わりにする。同じ requestId の返事が
   * もう出ていれば出し直さない (つなぎ直したときの送り直し)。返事の requestId を返す (ack に使う)。
   */
  socketResult(delivery: Pick<Delivery, "publish">, p: string, name: string, data: unknown): string {
    const rid = (data as Record<string, unknown> | null)?.requestId;
    if (typeof rid !== "string") throw new RpcError(ERR.invalidParams, "result needs a requestId");
    const dup = this.ctx.q(`SELECT 1 FROM events WHERE name = ? AND source = ? AND json_extract(data, '$.requestId') = ?`, name, p, rid).length;
    if (!dup) delivery.publish(p, name, data);
    this.ctx.q(`UPDATE jobs SET state = 'finished', updated = ? WHERE principal = ? AND request_id = ?`, this.ctx.now(), p, rid);
    return rid;
  }
  /** 受け手のおかしな行など、つながりは保ったままの問題を残す。 */
  noteSocketError(p: string, error: string) {
    this.ctx.setMeta(`socket_error:${p}`, JSON.stringify({ at: iso(this.ctx.now()), error }));
  }
  /** つながり具合を残す (点検と events_status に出る)。 */
  noteSocket(p: string, up: boolean, error?: string) {
    const now = this.ctx.now();
    if (up) { this.ctx.setMeta(`socket_up:${p}`, String(now)); this.ctx.q(`DELETE FROM meta WHERE key = ?`, `socket_down:${p}`); }
    else {
      if (this.ctx.meta(`socket_down:${p}`) === null) this.ctx.setMeta(`socket_down:${p}`, String(now));
      if (error) this.ctx.setMeta(`socket_error:${p}`, JSON.stringify({ at: iso(now), error }));
      this.limits.count(p, "socket_failed");
    }
  }

  // ---- 依頼 ----
  /** 依頼の data を、ハブが付ける 2 つを仮に足して確かめる。出し手が付けてきたら断る。 */
  checkRequest(type: EventType, data: unknown) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new RpcError(ERR.invalidParams, "data must be an object");
    if ("requestId" in data || "requestedAt" in data) throw new RpcError(ERR.invalidParams, "requestId と requestedAt はハブが付ける");
    const errors = validate(type.payloadSchema, { ...data, requestId: `req_${"0".repeat(24)}`, requestedAt: iso(this.ctx.now()) });
    if (errors.length) throw new RpcError(ERR.invalidParams, "data does not match the event's payloadSchema", { errors });
  }

  // ---- 依頼の状態・結果・取り消し (requests_*) ----
  /** 依頼の状態が変わったかもしれないことを、待っている呼び出しに知らせる。 */
  notify() {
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
  markRequest(data: Record<string, unknown>, col: "delivered" | "cancelled", at: number) {
    const rid = data.requestId;
    if (typeof rid !== "string") return;
    this.ctx.q(`INSERT INTO request_marks (request_id, ${col}) VALUES (?, ?)
      ON CONFLICT(request_id) DO UPDATE SET ${col} = COALESCE(${col}, excluded.${col})`, rid, at);
    this.notify();
  }
  cancelledAt(data: string): number | null {
    const rid = (JSON.parse(data) as Record<string, unknown>).requestId;
    if (typeof rid !== "string") return null;
    return this.ctx.q<{ c: number | null }>(`SELECT cancelled AS c FROM request_marks WHERE request_id = ?`, rid)[0]?.c ?? null;
  }
  /** 依頼の道具を使える入口か (依頼の種類を出せる入口)。 */
  canRequest(p: string): boolean {
    return this.ctx.principals.get(p)?.canPublish.some((r) => this.ctx.types.get(r.name)?.request) ?? false;
  }
  /** requestId の依頼と返事を探す。出し手か管理の入口でなければ見つからない扱い。 */
  private findRequest(p: string, requestId: unknown) {
    if (typeof requestId !== "string" || !/^req_[a-f0-9]{8,64}$/.test(requestId)) throw new RpcError(ERR.invalidParams, "requestId は req_ で始まる受付番号");
    const names = this.ctx.config.eventTypes.filter((t) => t.request).map((t) => t.name);
    if (!names.length) throw new RpcError(ERR.notFound, "unknown request");
    const req = this.ctx.q<EventRow>(`SELECT seq, id, name, ts, data, source, recipient FROM events
      WHERE name IN (${names.map(() => "?").join(", ")}) AND json_extract(data, '$.requestId') = ? ORDER BY seq LIMIT 1`, ...names, requestId)[0];
    if (!req || (req.source !== p && !this.ctx.principals.get(p)?.admin)) {
      throw new RpcError(ERR.notFound, `受付番号 ${requestId} の依頼が無い (${this.ctx.config.retentionDays} 日より前のものは消える)`);
    }
    const type = this.ctx.types.get(req.name)!;
    const reply = type.reply === undefined ? undefined : this.ctx.q<EventRow>(`SELECT seq, id, name, ts, data, source, recipient FROM events
      WHERE name = ? AND json_extract(data, '$.requestId') = ? ORDER BY seq LIMIT 1`, type.reply, requestId)[0];
    const marks = this.ctx.q<{ delivered: number | null; cancelled: number | null }>(
      `SELECT delivered, cancelled FROM request_marks WHERE request_id = ?`, requestId)[0];
    const to = req.recipient;
    const socket = to !== null && !!this.ctx.principals.get(to)?.socket;
    const job = socket ? this.ctx.q<{ state: string }>(`SELECT state FROM jobs WHERE principal = ? AND event_id = ?`, to, req.id)[0] : undefined;
    // 届いた時刻を記録する前に出した依頼は、受け手の購読の位置から届いたかだけを見る。
    const sub = !socket && to !== null ? this.ctx.q<{ last_seq: number }>(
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
  cancelRequest(delivery: Pick<Delivery, "emit">, p: string, requestId: unknown) {
    const before = this.requestStatus(p, requestId);
    if (before.state === "done" || before.state === "failed" || before.state === "cancelled") {
      return { requestId, cancelled: false, state: before.state, note: "もう終わっている依頼なので、何もしていない" };
    }
    const f = this.findRequest(p, requestId);
    const now = this.ctx.now();
    if (before.state === "waiting") {
      this.markRequest(JSON.parse(f.req.data) as Record<string, unknown>, "cancelled", now);
      if (f.socket) this.ctx.q(`UPDATE jobs SET state = 'finished', updated = ? WHERE principal = ? AND event_id = ?`, now, f.req.recipient, f.req.id);
      return { requestId, cancelled: true, state: "cancelled", note: "受け手に届ける前だったので、届けるのをやめた" };
    }
    if (f.socket || !f.type.cancel || f.req.recipient === null) {
      throw new RpcError(ERR.unsupported, `${f.req.recipient ?? "受け手"} は作業を始めた依頼を止められない。返事を待つ`);
    }
    this.markRequest(JSON.parse(f.req.data) as Record<string, unknown>, "cancelled", now);
    delivery.emit(HUB, f.type.cancel, { requestId, cancelledAt: iso(now) }, f.req.recipient, true);
    return { requestId, cancelled: true, state: "cancelled",
      note: `届いた後だったので、${f.req.recipient} に取り消し (${f.type.cancel}) を送った。止まるかは受け手しだいで、返事が来れば requests_result で読める` };
  }
}
