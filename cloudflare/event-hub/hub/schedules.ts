import type { HubContext } from "./context.ts";
import type { HubConfig, Principal, Schedule } from "./types.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** 定期実行の時刻を過ぎてからでも出す長さ。これより遅れた回は飛ばす (設定を足した日に、過ぎた時刻の分を出さない)。 */
const SCHEDULE_GRACE_MS = 60 * MIN;

export function validateSchedules(config: HubConfig, principals: ReadonlyMap<string, Principal>) {
  const ids = new Set<string>();
  for (const s of config.schedules ?? []) {
    if (ids.has(s.id)) throw new Error(`schedule ${s.id}: duplicate id`);
    ids.add(s.id);
    if (!principals.has(s.source)) throw new Error(`schedule ${s.id}: unknown source ${s.source}`);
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
}

export class Schedules {
  private readonly ctx: HubContext;

  constructor(ctx: HubContext) {
    this.ctx = ctx;
  }

  // ---- 定期実行 ----
  private scheduledOn(s: Schedule, day: string): boolean {
    if (s.activeFrom && day < s.activeFrom) return false;
    if (s.activeUntil && day > s.activeUntil) return false;
    return !s.weekdays || s.weekdays.includes(new Date(`${day}T00:00:00Z`).getUTCDay());
  }
  /** まだ済んでいない回のうち、いちばん早い時刻。遅れすぎた回は数えない。 */
  nextRun(s: Schedule): { day: string; at: number } | null {
    const now = this.ctx.now(), last = this.ctx.meta(`schedule_day:${s.id}`) ?? "";
    const yesterday = this.ctx.day(now - DAY), from = s.activeFrom && s.activeFrom > yesterday ? s.activeFrom : yesterday;
    for (let i = 0; i <= 8; i++) {
      const day = this.ctx.day(this.ctx.localTime(from, s.at) + i * DAY), at = this.ctx.localTime(day, s.at);
      if (day > last && this.scheduledOn(s, day) && now - at < SCHEDULE_GRACE_MS) return { day, at };
    }
    return null;
  }
  nextSchedule(): number | null {
    const times = (this.ctx.config.schedules ?? []).map((s) => this.nextRun(s)?.at).filter((t): t is number => t !== undefined);
    return times.length ? Math.min(...times) : null;
  }
  /**
   * 時刻の来た定期実行を 1 回ずつ出す。前の回がまだ進んでいる (次の段階の担当待ちも) なら今回は飛ばす。
   * 前の回を誰も取っていなければ、取り消して今回の分に替える (溜めない)。
   */
  runSchedules() {
    for (const s of this.ctx.config.schedules ?? []) {
      const run = this.nextRun(s);
      if (!run || run.at > this.ctx.now()) continue;
      const prev = this.scheduleTask(s), going = prev?.state === "working" || (prev?.state === "waiting" && prev.used.claims! > 0);
      const { troubles } = this.ctx.board, fresh = s.when ? troubles.fresh(`schedule:${s.id}:`) : null;
      if (!going && fresh?.length !== 0) {
        // 受け付けてから済みの印を付ける。途中で落ちても、同じ key なのでやり直しは 1 件にまとまる。
        const { taskId } = this.ctx.board.submit(s.source, { ...s.task, key: `schedule:${s.id}:${run.day}` });
        if (prev?.state === "waiting" && prev.taskId !== taskId) this.ctx.board.cancel(s.source, prev.taskId);
        this.ctx.setMeta(`schedule_task:${s.id}`, taskId);
        if (fresh) troubles.see(fresh); // 出した後に見たことにする。飛ばした日の失敗は、次の日に出る
      }
      this.ctx.setMeta(`schedule_day:${s.id}`, run.day);
    }
  }
  /** この定期実行が最後に出した作業。保存の期限で消えていれば null。 */
  private scheduleTask(s: Schedule) {
    const id = this.ctx.meta(`schedule_task:${s.id}`);
    if (!id) return null;
    try { return this.ctx.board.status(s.source, id); } catch (e) {
      if ((e as Error).message === "unknown task") return null;
      throw e;
    }
  }
}
