import { iso, type HubContext } from "./context.ts";
import type { Limits } from "./limits.ts";

/** socket の受け手 (Principal.socket) に渡す作業と、つながり具合。 */
export class Sockets {
  private readonly ctx: HubContext;
  private readonly limits: Limits;

  constructor(ctx: HubContext, limits: Limits) {
    this.ctx = ctx;
    this.limits = limits;
  }

  /** つないでおく受け手: 作業中のものがあるか、取れる作業が待っている。 */
  wanted(): string[] {
    return [...this.ctx.principals.values()]
      .filter((p) => p.socket && (this.ctx.board.active(p.name).length || this.ctx.offer(p.name))).map((p) => p.name);
  }

  /** 受け手の返事。条件の残った done は、できたところまでとして次の担当に渡す。 */
  result(p: string, data: unknown): string {
    const args = data as Record<string, unknown> | null;
    if (typeof args?.requestId !== "string") throw new Error("result needs a requestId");
    const r = this.ctx.board.finish(p, args);
    if (!r.accepted && r.missing) this.ctx.board.finish(p, { ...args, result: "handoff" });
    return args.requestId;
  }

  /** 受け手のおかしな行など、つながりは保ったままの問題を残す。 */
  noteError(p: string, error: string) {
    this.ctx.setMeta(`socket_error:${p}`, JSON.stringify({ at: iso(this.ctx.now()), error }));
  }

  note(p: string, up: boolean, error?: string) {
    const now = this.ctx.now();
    if (up) { this.ctx.setMeta(`socket_up:${p}`, String(now)); this.ctx.q(`DELETE FROM meta WHERE key = ?`, `socket_down:${p}`); }
    else {
      if (this.ctx.meta(`socket_down:${p}`) === null) this.ctx.setMeta(`socket_down:${p}`, String(now));
      if (error) this.noteError(p, error);
      this.limits.count(p, "socket_failed");
    }
  }
}
