// socket の受け手 (Principal.socket) へのつながり。Durable Object の中で動く。
// 渡す作業があるあいだだけ TCP の接続を開いておき、1 行 1 つの JSON (NDJSON) でやり取りする。
//   ハブ → 受け手: {"type":"offer"}                  取れる作業がある
//                  {"type":"task","data":…}          取得した作業 (つなぐたびに、終わっていないものを送り直す)
//                  {"type":"stop","requestId":…}     期限切れか取り消し。作業を止める (取り消しはその場で送る)
//                  {"type":"ack","requestId":…}      結果を受け取った
//                  {"type":"team","requestId":…,"team":[…]}  仲間の専門家の途中の記録 (変わったときだけ)
//   受け手 → ハブ: {"type":"pull","model":…,"capabilities":[…]}  空きがあれば取る (空なら今は取らない)
//                  {"type":"progress","data":{requestId,…}}       途中の記録を保存する
//                  {"type":"result","data":{requestId,…}}         結果 (ack が来るまで、つなぐたびに送り直す)
//                  {"type":"ping","active":[…]}                   生きている合図 (HEARTBEAT_MS ごと)。active の期限を延ばす
// 受け手の結果は来たその場で扱うので、待つのに見回り (ポーリング) はしない。
import type { Hub } from "./core.ts";

export interface SocketLike {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}
export type OpenSocket = () => SocketLike;

/** 受け手はこの間隔で ping を送る。これの 3 倍なにも来なければ切れたとみなす。 */
export const HEARTBEAT_MS = 20_000;
/** 1 行の上限 (途中の記録は 48 KB まで)。 */
const MAX_LINE = 128 * 1024;

export class SocketLink {
  private hub: Hub;
  private principal: string;
  private open: OpenSocket;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private offered = false;
  private sent = new Set<string>();
  private told = "";
  private running: Promise<boolean> | null = null;
  private stop: (() => void) | null = null;

  constructor(hub: Hub, principal: string, open: OpenSocket) {
    this.hub = hub;
    this.principal = principal;
    this.open = open;
  }

  get alive(): boolean { return this.running !== null; }

  private jobs() { return this.hub.board.active(this.principal); }

  /**
   * 渡す作業があればつなぎ、つながっていれば新しい作業を送る。返す Promise は、つながりが閉じたときに
   * 終わり、作業をすべて返し終えて閉じたなら true、途中で切れたなら false。
   */
  kick(): Promise<boolean> | null {
    if (this.running) { void this.sendJobs(); return this.running; }
    if (!this.jobs().length && !this.hub.offer(this.principal)) return null;
    this.running = this.run().finally(() => { this.running = null; this.writer = null; this.offered = false; this.sent.clear(); this.stop = null; });
    return this.running;
  }

  /** つながりを切る (テストと止めるとき)。 */
  close() { this.stop?.(); }

  private async run(): Promise<boolean> {
    let sock: SocketLike;
    try {
      sock = this.open();
    } catch (err) {
      this.hub.noteSocket(this.principal, false, `connect: ${String(err).slice(0, 200)}`);
      return false;
    }
    const reader = sock.readable.getReader();
    this.writer = sock.writable.getWriter();
    let stopped = false;
    const stopped$ = new Promise<"stop">((resolve) => { this.stop = () => { stopped = true; resolve("stop"); }; });
    const decoder = new TextDecoder();
    let buf = "", greeted = false, done = false;
    try {
      await this.sendJobs();
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), HEARTBEAT_MS * 3); });
        const r = await Promise.race([reader.read(), timeout, stopped$]);
        if (timer !== null) clearTimeout(timer);
        if (r === "stop") break;
        if (r === "timeout") throw new Error("no heartbeat");
        if (r.done) throw new Error("closed by receiver");
        if (!greeted) { greeted = true; this.hub.noteSocket(this.principal, true); }
        buf += decoder.decode(r.value, { stream: true });
        if (buf.length > MAX_LINE * 4) throw new Error("line too long");
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) await this.handle(line);
        }
        await this.stopGone();
        // 結果をすべて受け取り終えたら閉じる。次の作業が来たらまたつなぐ。
        if (!this.jobs().length && !this.offered) { done = true; break; }
      }
      return done || stopped;
    } catch (err) {
      this.hub.noteSocket(this.principal, false, String(err instanceof Error ? err.message : err).slice(0, 200));
      return false;
    } finally {
      reader.releaseLock();
      try { await this.writer?.close(); } catch { /* 切れていれば閉じられない */ }
      try { await sock.close(); } catch { /* 同上 */ }
    }
  }

  private async handle(line: string) {
    if (line.length > MAX_LINE) throw new Error("line too long");
    let msg: { type?: unknown; model?: unknown; capabilities?: string[]; active?: unknown; data?: unknown };
    try { msg = JSON.parse(line) as typeof msg; } catch { throw new Error("bad json from receiver"); }
    const data = (msg.data ?? null) as Record<string, unknown> | null;
    switch (msg.type) {
      case "ping":
        for (const id of Array.isArray(msg.active) ? msg.active.slice(0, 8) : []) await this.renew({ requestId: id });
        return;
      case "progress":
        if (data) await this.renew(data);
        return;
      case "pull":
        if (!this.offered) return;
        this.offered = false;
        if (msg.capabilities?.length && this.hub.board.claim(this.principal, msg.capabilities, msg.model)) await this.sendJobs();
        else this.hub.decline(this.principal);
        return;
      case "result":
        try {
          this.hub.socketResult(this.principal, data);
        } catch (err) {
          // 形の合わない結果は捨てる (受け手が送り直し続けないよう ack はする)。作業は期限切れで次の担当に回る。
          this.hub.noteSocketError(this.principal, `bad result: ${String(err instanceof Error ? err.message : err).slice(0, 150)}`);
        }
        if (typeof data?.requestId === "string") {
          this.sent.delete(data.requestId);
          await this.write({ type: "ack", requestId: data.requestId });
        }
        return;
      default: // 知らない種類は読み飛ばす (受け手を先に新しくできるように)。
    }
  }

  private async renew(args: Record<string, unknown>) {
    try {
      const { renewed, team } = this.hub.board.renew(this.principal, args);
      if (!renewed) return await this.stopOne(args.requestId);
      const told = JSON.stringify([args.requestId, team]);
      if (team && told !== this.told) { this.told = told; await this.write({ type: "team", requestId: args.requestId, team }); }
    } catch (err) {
      this.hub.noteSocketError(this.principal, `bad progress: ${String(err instanceof Error ? err.message : err).slice(0, 150)}`);
    }
  }

  /** 渡した後で取り消しや期限切れになった作業を、受け手に止めさせる。 */
  private async stopGone() {
    const active = new Set(this.jobs().map((j) => j.requestId));
    for (const id of [...this.sent]) if (!active.has(id)) await this.stopOne(id);
  }
  private async stopOne(requestId: unknown) {
    this.sent.delete(requestId as string);
    await this.write({ type: "stop", requestId });
  }

  private async sendJobs() {
    if (!this.writer) return;
    await this.stopGone();
    const jobs = this.jobs();
    if (!jobs.length && !this.offered && this.hub.offer(this.principal)) {
      this.offered = true;
      await this.write({ type: "offer" });
    }
    for (const data of jobs) {
      if (this.sent.has(data.requestId)) continue;
      this.sent.add(data.requestId);
      await this.write({ type: "task", data });
    }
  }

  private async write(msg: unknown) {
    await this.writer?.write(new TextEncoder().encode(JSON.stringify(msg) + "\n"));
  }
}
