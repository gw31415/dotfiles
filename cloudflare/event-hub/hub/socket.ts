// socket の受け手 (Principal.socket) へのつながり。Durable Object の中で動く。
// 受け手に渡す依頼があるあいだだけ TCP の接続を開いておき、1 行 1 つの JSON (NDJSON) でやり取りする。
//   ハブ → 受け手: {"type":"task","name":…,"data":…}  依頼 (つなぐたびに、終わっていないものを全部送り直す)
//                  {"type":"ack","requestId":…}      返事を受け取った
//   受け手 → ハブ: {"type":"accepted","requestId":…} 依頼を預かった (受け手は requestId で重なりを捨てる)
//                  {"type":"result","name":…,"data":…} 返事 (ack が来るまで、つなぐたびに送り直す)
//                  {"type":"ping"}                   生きている合図 (HEARTBEAT_MS ごと)
// 受け手の返事は来たその場で出すので、返事を待つのに見回り (ポーリング) はしない。
import type { Hub } from "./core.ts";

export interface SocketLike {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}
export type OpenSocket = () => SocketLike;

/** 受け手はこの間隔で ping を送る。これの 3 倍なにも来なければ切れたとみなす。 */
export const HEARTBEAT_MS = 20_000;
/** 1 行の上限 (依頼と返事はどちらも数 KB)。 */
const MAX_LINE = 64 * 1024;

export class SocketLink {
  private hub: Hub;
  private principal: string;
  private open: OpenSocket;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private offered=false;
  private sent = new Set<string>();
  private running: Promise<boolean> | null = null;
  private stop: (() => void) | null = null;

  constructor(hub: Hub, principal: string, open: OpenSocket) {
    this.hub = hub;
    this.principal = principal;
    this.open = open;
  }

  get alive(): boolean { return this.running !== null; }

  /**
   * 渡す依頼があればつなぎ、つながっていれば新しい依頼を送る。返す Promise は、つながりが閉じたときに
   * 終わり、依頼をすべて返し終えて閉じたなら true、途中で切れたなら false。
   */
  kick(): Promise<boolean> | null {
    if (this.running) { void this.sendJobs(); return this.running; }
    if (!this.hub.openJobs(this.principal).length && !this.hub.offer(this.principal)) return null;
    this.running = this.run().finally(() => { this.running = null; this.writer = null; this.offered=false; this.sent.clear(); this.stop = null; });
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
        // 返事をすべて受け取り終えたら閉じる。次の依頼が来たらまたつなぐ。
        if (!this.hub.openJobs(this.principal).length && !this.offered) { done = true; break; }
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
    let msg: { model?:unknown; capabilities?:string[]; active?:string[]; type?: unknown; requestId?: unknown; name?: unknown; data?: unknown };
    try { msg = JSON.parse(line) as typeof msg; } catch { throw new Error("bad json from receiver"); }
    if (msg.type === "ping") {
      if(Array.isArray(msg.active)) for(const id of msg.active.slice(0,8)) this.hub.board.renew(this.principal,id)
      return
    }
    if(msg.type==="pull" && this.offered){
      this.offered=false
      if(!this.hub.openJobs(this.principal).length && msg.capabilities?.length && this.hub.board.claim(this.principal,msg.capabilities,msg.model)) await this.sendJobs()
      else this.hub.decline(this.principal)
      return
    }
    if (msg.type === "accepted" && typeof msg.requestId === "string") { this.hub.jobAccepted(this.principal, msg.requestId); return; }
    if (msg.type === "result" && typeof msg.name === "string") {
      let rid: string;
      try {
        rid = this.hub.socketResult(this.principal, msg.name, msg.data);
      } catch (err) {
        // 形の合わない返事は出さずに捨てる (受け手が送り直し続けないよう ack はする)。
        const r = (msg.data as Record<string, unknown> | null)?.requestId;
        this.hub.noteSocketError(this.principal, `bad result: ${String(err instanceof Error ? err.message : err).slice(0, 150)}`);
        if (typeof r !== "string") return;
        rid = r;
      }
      await this.write({ type: "ack", requestId: rid });
      return;
    }
    // 知らない種類は読み飛ばす (受け手を先に新しくできるように)。
  }

  private async sendJobs() {
    if (!this.writer) return;
    const jobs=this.hub.openJobs(this.principal)
    if(!jobs.length && !this.offered && this.hub.offer(this.principal)){
      this.offered=true
      await this.write({type:"offer"})
    }
    for (const j of jobs) {
      if (this.sent.has(j.eventId)) continue;
      this.sent.add(j.eventId);
      await this.write({ type: "task", name: j.name, data: j.data });
    }
  }

  private async write(msg: unknown) {
    await this.writer?.write(new TextEncoder().encode(JSON.stringify(msg) + "\n"));
  }
}
