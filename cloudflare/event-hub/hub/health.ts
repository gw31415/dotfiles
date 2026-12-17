import { CANARY_URL, HUB, MIN, iso, type Health, type HubContext, type Problem, type Sub } from "./context.ts";
import { randomHex, verifySignature } from "./webhook.ts";
import { safeHost, type Subscriptions } from "./subscriptions.ts";
import type { Limits } from "./limits.ts";
import type { Requests } from "./requests.ts";
import type { Delivery } from "./delivery.ts";

// ---- 自分宛ての hub.canary ----
export async function receiveCanary(ctx: HubContext, sub: Sub, headers: Record<string, string>, body: string): Promise<string> {
  const ok = await verifySignature(sub.secret, new Headers(headers), body, Math.floor(ctx.now() / 1000));
  if (!ok) return "challenge_failed";
  const sentAt = (JSON.parse(body) as { data: { sentAt: string } }).data.sentAt;
  ctx.setMeta("canary_seen", String(Date.parse(sentAt)));
  return "ok";
}

export class HubHealth {
  private readonly ctx: HubContext;
  private readonly subscriptions: Subscriptions;
  private readonly delivery: Delivery;
  private readonly requests: Requests;
  private readonly limits: Limits;

  constructor(ctx: HubContext, subscriptions: Subscriptions, delivery: Delivery, requests: Requests, limits: Limits) {
    this.ctx = ctx;
    this.subscriptions = subscriptions;
    this.delivery = delivery;
    this.requests = requests;
    this.limits = limits;
  }

  private async ensureCanary() {
    if (!this.ctx.types.has("hub.canary")) return;
    const exists = this.ctx.q(`SELECT id FROM subs WHERE internal = 1 AND name = 'hub.canary'`).length;
    if (!exists) {
      const secret = `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
      await this.subscriptions.upsert(HUB, "hub.canary", {}, CANARY_URL, secret, { cursor: null }, true);
    }
  }

  // ---- 自己点検 ----
  async selfCheck(): Promise<Health> {
    const now = this.ctx.now();
    await this.ensureCanary();
    this.delivery.prune();
    // 古いイベントを消す (連番が戻らないよう、最後の 1 件は残す)。
    this.ctx.q(`DELETE FROM events WHERE ts < ? AND seq < (SELECT MAX(seq) FROM events)`, now - this.ctx.config.retentionDays * 24 * 60 * MIN);
    this.ctx.q(`DELETE FROM verified WHERE at < ?`, now - this.ctx.config.verificationTtlMs);
    this.ctx.q(`DELETE FROM request_marks WHERE COALESCE(cancelled, delivered, 0) < ?`, now - this.ctx.config.retentionDays * 24 * 60 * MIN);
    this.ctx.q(`DELETE FROM stats WHERE day < ?`, this.limits.day(now - 30 * 24 * 60 * MIN));

    const problems: Problem[] = [];
    const add = (key: string, detail: string, since = now) => problems.push({ key, detail, since });

    // hub.canary: 1 時間ごとに自分宛てに流し、署名の確認まで通ったかを見る。
    if (this.ctx.types.has("hub.canary")) {
      const sent = Number(this.ctx.meta("canary_sent") ?? 0), seen = Number(this.ctx.meta("canary_seen") ?? 0);
      if (sent && seen < sent && now - sent > 15 * MIN) add("canary.not_delivered", "自分宛ての hub.canary が 15 分たっても届いていない", sent);
      if (!sent || now - sent >= this.ctx.config.canaryIntervalMs) {
        this.delivery.publish(HUB, "hub.canary", { sentAt: iso(now), nonce: randomHex(8) }, HUB);
        this.ctx.setMeta("canary_sent", String(now));
      }
    }

    // alarm が止まっていないか。
    const stalled = this.ctx.q<{ t: number }>(`SELECT MIN(next_at) AS t FROM subs WHERE next_at IS NOT NULL AND next_at < ? AND attempt = 0`, now - 5 * MIN)[0]?.t;
    if (stalled) add("alarm.stalled", "送るはずの時刻を 5 分過ぎても送っていない購読がある", stalled);

    for (const sub of this.ctx.q<Sub>(`SELECT * FROM subs WHERE internal = 0`)) {
      if (sub.failed_since !== null && now - sub.failed_since > 30 * MIN) {
        add(`delivery.failing:${sub.principal}:${sub.name}`, `受け口への配信が 30 分以上失敗している (${sub.last_error ?? "-"})`, sub.failed_since);
      }
      const first = this.delivery.pending(sub, 1)[0];
      if (first && now - first.ts > this.ctx.config.backlogAlertMs) {
        add(`backlog:${sub.principal}:${sub.name}`, "届けていないイベントが長く残っている", first.ts);
      }
    }

    // socket の受け手: 終わらない依頼は 1 日で捨て、依頼があるのに 10 分以上つながらなければ異常。
    this.ctx.q(`DELETE FROM jobs WHERE (state = 'finished' AND updated < ?) OR created < ?`, now - 24 * 60 * MIN, now - 24 * 60 * MIN);
    for (const p of this.requests.socketWanted()) {
      const down = Number(this.ctx.meta(`socket_down:${p}`) ?? 0);
      if (down && now - down > 10 * MIN) add(`socket.down:${p}`, "依頼があるのに受け手に 10 分以上つながらない", down);
    }

    const today = this.limits.day(now);
    for (const p of this.ctx.config.principals) {
      for (const pool of ["normal", "alert"]) {
        if (this.ctx.meta(`rate_limited:${p.name}:${pool}`) === today) add(`rate_limited:${p.name}`, "今日の送る上限に当たった");
      }
    }

    for (const d of this.ctx.config.deadlines) {
      let day = today;
      if (now < this.limits.localTime(day, d.dueAt)) day = this.limits.day(now - 24 * 60 * MIN);
      if (d.activeFrom && day < d.activeFrom) continue;
      const from = this.limits.localTime(day, d.windowStart), due = this.limits.localTime(day, d.dueAt);
      const rows = this.ctx.q<{ data: string }>(`SELECT data FROM events WHERE name = ? AND source = ? AND ts >= ?`, d.name, d.source, from);
      const hit = rows.some((r) => {
        const data = JSON.parse(r.data) as Record<string, unknown>;
        return Object.entries(d.match ?? {}).every(([k, v]) => data[k] === v);
      });
      if (!hit) add(`deadline:${d.id}`, `${d.dueAt} までに来るはずの ${d.name} が来ていない`, due);
    }

    for (const e of this.ctx.config.expectedSubscriptions) {
      const seen = this.ctx.q(`SELECT 1 FROM seen WHERE principal = ? AND name = ?`, e.principal, e.name).length;
      const active = this.ctx.q(`SELECT 1 FROM subs WHERE principal = ? AND name = ? AND (expires IS NULL OR expires > ?)`, e.principal, e.name, now).length;
      if (seen && !active) add(`subscription.missing:${e.principal}:${e.name}`, "あるはずの購読が無いか期限切れ");
    }

    // 開いている警報との差を hub.alert.opened / closed として流す。
    const open = new Map(this.ctx.q<{ key: string; since: number; detail: string }>(`SELECT * FROM alerts`).map((a) => [a.key, a]));
    for (const pr of problems) {
      if (open.has(pr.key)) { pr.since = open.get(pr.key)!.since; continue; }
      this.ctx.q(`INSERT INTO alerts (key, since, detail) VALUES (?, ?, ?)`, pr.key, pr.since, pr.detail);
      if (this.ctx.types.has("hub.alert.opened")) this.delivery.publish(HUB, "hub.alert.opened", { alert: pr.key, since: iso(pr.since) });
    }
    for (const [key, a] of open) {
      if (problems.some((pr) => pr.key === key)) continue;
      this.ctx.q(`DELETE FROM alerts WHERE key = ?`, key);
      if (this.ctx.types.has("hub.alert.closed")) this.delivery.publish(HUB, "hub.alert.closed", { alert: key, since: iso(a.since) });
    }

    const todayStats: Record<string, Record<string, number>> = {};
    for (const r of this.ctx.q<{ principal: string; counter: string; value: number }>(`SELECT principal, counter, value FROM stats WHERE day = ?`, today)) {
      (todayStats[r.principal] ??= {})[r.counter] = r.value;
    }
    return {
      checkedAt: iso(now), ok: problems.length === 0,
      problems: problems.map((pr) => ({ key: pr.key, detail: pr.detail, since: iso(pr.since) })), today: todayStats,
    };
  }

  /** 購読と警報の一覧 (events_status ツール)。秘密と url の道は返さない。 */
  status(p: string, all: boolean) {
    const subs = this.ctx.q<Sub>(`SELECT * FROM subs WHERE internal = 0 ${all ? "" : "AND principal = ?"}`, ...(all ? [] : [p]));
    return {
      subscriptions: subs.map((s) => ({
        principal: s.principal, name: s.name, arguments: JSON.parse(s.args), host: safeHost(s.url),
        refreshBefore: s.expires === null ? null : iso(s.expires), cursor: String(s.last_seq), ...this.subscriptions.deliveryStatus(s),
      })),
      alerts: this.ctx.q<{ key: string; since: number }>(`SELECT key, since FROM alerts`).map((a) => ({ alert: a.key, since: iso(a.since) })),
      lastAlarm: this.ctx.meta("last_alarm") ? iso(Number(this.ctx.meta("last_alarm"))) : null,
      canary: { sent: this.ctx.meta("canary_sent") ? iso(Number(this.ctx.meta("canary_sent"))) : null, seen: this.ctx.meta("canary_seen") ? iso(Number(this.ctx.meta("canary_seen"))) : null },
      cursor: String(this.delivery.headSeq()),
      calls: this.callStats(p, all),
      sockets: this.ctx.config.principals.filter((x) => x.socket && (all || x.name === p)).map((x) => ({
        principal: x.name,
        openJobs: this.ctx.q<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE principal = ? AND state != 'finished'`, x.name)[0]!.n,
        lastUp: this.ctx.meta(`socket_up:${x.name}`) ? iso(Number(this.ctx.meta(`socket_up:${x.name}`))) : null,
        downSince: this.ctx.meta(`socket_down:${x.name}`) ? iso(Number(this.ctx.meta(`socket_down:${x.name}`))) : null,
        lastError: this.ctx.meta(`socket_error:${x.name}`) ? JSON.parse(this.ctx.meta(`socket_error:${x.name}`)!) as unknown : null,
      })),
    };
  }

  /** 今日の入口ごとの呼び出しの数と、断った最後の 1 件。 */
  private callStats(p: string, all: boolean) {
    const out: Record<string, { today: Record<string, number>; lastError: unknown }> = {};
    const rows = this.ctx.q<{ principal: string; counter: string; value: number }>(
      `SELECT principal, counter, value FROM stats WHERE day = ? AND counter LIKE 'rpc:%' ${all ? "" : "AND principal = ?"}`,
      ...(all ? [this.limits.day()] : [this.limits.day(), p]));
    for (const r of rows) (out[r.principal] ??= { today: {}, lastError: null }).today[r.counter.slice(4)] = r.value;
    for (const name of all ? [...this.ctx.principals.keys()] : [p]) {
      const raw = this.ctx.meta(`last_rpc_error:${name}`);
      if (raw) (out[name] ??= { today: {}, lastError: null }).lastError = JSON.parse(raw);
    }
    return out;
  }
}
