import { MIN, iso, type HubContext } from "./context.ts";

export class Limits {
  private readonly ctx: HubContext;

  constructor(ctx: HubContext) {
    this.ctx = ctx;
  }

  /** 設定の時刻帯での日付 (YYYY-MM-DD)。 */
  day(ms = this.ctx.now()): string {
    return new Date(ms + this.ctx.config.timeZoneOffsetMinutes * MIN).toISOString().slice(0, 10);
  }
  localTime(day: string, hhmm: string): number {
    return Date.parse(`${day}T${hhmm}:00Z`) - this.ctx.config.timeZoneOffsetMinutes * MIN;
  }
  count(principal: string, counter: string, by = 1) {
    if (by <= 0) return;
    this.ctx.q(`INSERT INTO stats (day, principal, counter, value) VALUES (?, ?, ?, ?)
      ON CONFLICT(day, principal, counter) DO UPDATE SET value = value + excluded.value`, this.day(), principal, counter, by);
  }

  /** 入口ごとの呼び出しを数え、断った最後の 1 件を残す (疎通の確認用。events_status と点検に出る)。 */
  noteRpc(principal: string, method: string, error?: string) {
    this.count(principal, `rpc:${method}`);
    if (error !== undefined) this.ctx.setMeta(`last_rpc_error:${principal}`, JSON.stringify({ at: iso(this.ctx.now()), method, error }));
  }

  /** トークンを 1 つ取る。取れたら 0、取れなければ次に取れるまでの ms。 */
  take(principal: string, pool: string, limits: { burst: number; refillPerMinute: number; perDay: number; alertsPerDay: number }): number {
    const now = this.ctx.now(), today = this.day(now);
    const row = this.ctx.q<{ tokens: number; updated: number; day: string; count: number }>(
      `SELECT tokens, updated, day, count FROM buckets WHERE principal = ? AND pool = ?`, principal, pool)[0];
    const burst = pool === "alert" ? limits.alertsPerDay : limits.burst;
    const perDay = pool === "alert" ? limits.alertsPerDay : limits.perDay;
    let tokens = row ? Math.min(burst, row.tokens + ((now - row.updated) / MIN) * (pool === "alert" ? burst : limits.refillPerMinute)) : burst;
    let count = row && row.day === today ? row.count : 0;
    let wait = 0;
    if (count >= perDay) {
      wait = this.localTime(this.day(now + 24 * 60 * MIN), "00:00") - now;
      this.ctx.setMeta(`rate_limited:${principal}:${pool}`, today);
    } else if (tokens < 1) {
      wait = Math.ceil(((1 - tokens) / limits.refillPerMinute) * MIN);
    } else {
      tokens -= 1;
      count += 1;
    }
    this.ctx.q(`INSERT INTO buckets (principal, pool, tokens, updated, day, count) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(principal, pool) DO UPDATE SET tokens = excluded.tokens, updated = excluded.updated, day = excluded.day, count = excluded.count`,
      principal, pool, tokens, now, today, count);
    return wait;
  }
}
