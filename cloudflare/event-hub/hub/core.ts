// ハブの本体。Durable Object の SQLite (と同じ形の exec を持つもの) の上で動く。
// 受け手・出し手・種類・上限は HubConfig から受け取り、ここには環境に依存する値を置かない。
import type { Board } from "./board.ts";
import { HUB, HubContext, type Health, type SqlLike, type Transport } from "./context.ts";
import type { HubConfig, Principal } from "./types.ts";
import { Limits } from "./limits.ts";
import { Requests } from "./requests.ts";
import { Delivery } from "./delivery.ts";
import { Subscriptions } from "./subscriptions.ts";
import { Schedules } from "./schedules.ts";
import { HubHealth } from "./health.ts";

export { ERR, HUB, RpcError } from "./context.ts";
export type { Health, Problem, SqlLike, Transport, TransportResponse } from "./context.ts";

export class Hub {
  readonly board: Board;
  readonly config: HubConfig;
  private readonly ctx: HubContext;
  private readonly limits: Limits;
  private readonly requests: Requests;
  private readonly delivery: Delivery;
  private readonly subscriptions: Subscriptions;
  private readonly health: HubHealth;

  constructor(sql: SqlLike, config: HubConfig, opts: { transport: Transport; now?: () => number }) {
    this.config = config;
    this.ctx = new HubContext(sql, config, opts, (capability) => {
      if (this.ctx.types.has("tasks.available")) return this.publish(HUB, "tasks.available", { capability }).cursor;
    });
    this.board = this.ctx.board;
    const schedules = new Schedules(this.ctx);
    this.limits = new Limits(this.ctx);
    this.requests = new Requests(this.ctx, this.limits);
    this.delivery = new Delivery(this.ctx, this.limits, this.requests, schedules);
    this.subscriptions = new Subscriptions(this.ctx, this.delivery);
    this.health = new HubHealth(this.ctx, this.subscriptions, this.delivery, this.requests, schedules);
  }

  offer(p: string) {
    return this.ctx.offer(p);
  }

  decline(p: string) {
    this.ctx.decline(p);
  }

  /** 設定の時刻帯での日付 (YYYY-MM-DD)。 */
  day(ms = this.ctx.now()): string {
    return this.ctx.day(ms);
  }

  principal(name: string): Principal | undefined {
    return this.ctx.principals.get(name);
  }

  /** 入口ごとの呼び出しを数え、断った最後の 1 件を残す (疎通の確認用。events_status と点検に出る)。 */
  noteRpc(principal: string, method: string, error?: string) {
    return this.limits.noteRpc(principal, method, error);
  }

  listEvents(p: string) {
    return this.subscriptions.listEvents(p);
  }

  async subscribe(p: string, params: Record<string, unknown>) {
    return this.subscriptions.subscribe(p, params);
  }

  async unsubscribe(p: string, params: Record<string, unknown>) {
    return this.subscriptions.unsubscribe(p, params);
  }

  /** 出し手が出す。request の種類はハブが requestId と requestedAt を付けて { requestId, eventId, cursor } を返す。 */
  publish(source: string, name: string, data: unknown, to?: string) {
    return this.delivery.publish(source, name, data, to);
  }

  /** 終わっていない依頼を持つ socket の受け手。 */
  socketWanted(): string[] {
    return this.requests.socketWanted();
  }

  /** 受け手にまだ渡し終えていない依頼 (古い順)。消えたイベントの依頼は捨てる。 */
  openJobs(p: string): { eventId: string; name: string; data: unknown; state: string }[] {
    return this.requests.openJobs(p);
  }

  /** 受け手が依頼を預かった。 */
  jobAccepted(p: string, requestId: string) {
    return this.requests.jobAccepted(p, requestId);
  }

  /**
   * 受け手から返事が来た。この受け手を出し手として出し、依頼を終わりにする。同じ requestId の返事が
   * もう出ていれば出し直さない (つなぎ直したときの送り直し)。返事の requestId を返す (ack に使う)。
   */
  socketResult(p: string, name: string, data: unknown): string {
    return this.requests.socketResult(this.delivery, p, name, data);
  }

  /** 受け手のおかしな行など、つながりは保ったままの問題を残す。 */
  noteSocketError(p: string, error: string) {
    return this.requests.noteSocketError(p, error);
  }

  /** つながり具合を残す (点検と events_status に出る)。 */
  noteSocket(p: string, up: boolean, error?: string) {
    return this.requests.noteSocket(p, up, error);
  }

  /** 何かが変わるか ms たつまで待つ (Durable Object の中で、次の出来事を待つあいだ他の呼び出しを止めない)。 */
  changed(ms: number): Promise<void> {
    return this.requests.changed(ms);
  }

  /** 依頼の道具を使える入口か (依頼の種類を出せる入口)。 */
  canRequest(p: string): boolean {
    return this.requests.canRequest(p);
  }

  /**
   * 依頼の状態。state は waiting (まだ受け手に届いていない)・working (届いた、返事はまだ)・done・failed (返事の result)・
   * cancelled (取り消した)。lastNoticeAt は出した・届いた・返事・取り消しのうち最後の時刻。
   */
  requestStatus(p: string, requestId: unknown) {
    return this.requests.requestStatus(p, requestId);
  }

  /** 依頼の返事 (返事の種類の data)。まだ無ければ result は null。 */
  requestResult(p: string, requestId: unknown) {
    return this.requests.requestResult(p, requestId);
  }

  /**
   * 依頼を取り消す。届ける前ならハブが届けるのをやめる。届いた後は、種類に cancel があればそれを受け手に出す
   * (止めるかは受け手しだい)。socket の受け手が預かった後と、終わった依頼は取り消せない。
   */
  cancelRequest(p: string, requestId: unknown) {
    return this.requests.cancelRequest(this.delivery, p, requestId);
  }

  /**
   * 読める種類のイベントを読む (返事の確かめ用)。after (cursor) が無ければ新しい limit 件、あればその後を古い順に。
   * 管理の入口でなければ、自分宛てか宛先の無いものだけ。
   */
  recent(p: string, args: Record<string, unknown>) {
    return this.delivery.recent(p, args);
  }

  /** 次に alarm を張る時刻 (無ければ null)。 */
  nextDue(): number | null {
    return this.delivery.nextDue();
  }

  async runDue(): Promise<number | null> {
    return this.delivery.runDue();
  }

  async selfCheck(): Promise<Health> {
    return this.health.selfCheck();
  }

  /** 購読と警報の一覧 (events_status ツール)。秘密と url の道は返さない。 */
  status(p: string, all: boolean) {
    return this.health.status(p, all);
  }
}
