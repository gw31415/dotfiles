// ハブの本体。Durable Object の SQLite (と同じ形の exec を持つもの) の上で動く。
// 受け手・出し手・種類・上限は HubConfig から受け取り、ここには環境に依存する値を置かない。
import type { Board } from "./board.ts";
import { HUB, HubContext, type Health, type SqlLike, type Transport } from "./context.ts";
import type { HubConfig, Principal } from "./types.ts";
import { Limits } from "./limits.ts";
import { Sockets } from "./sockets.ts";
import { Delivery } from "./delivery.ts";
import { Subscriptions } from "./subscriptions.ts";
import { Walker } from "./walker.ts";
import { Schedules } from "./schedules.ts";
import { HubHealth } from "./health.ts";

export { ERR, HUB, RpcError } from "./context.ts";
export type { Health, Problem, SqlLike, Transport, TransportResponse } from "./context.ts";

export class Hub {
  readonly board: Board;
  readonly config: HubConfig;
  /** 自律グラフを歩くプログラム。設定に無ければ動かない。 */
  readonly walker: Walker;
  private readonly ctx: HubContext;
  private readonly limits: Limits;
  private readonly sockets: Sockets;
  private readonly delivery: Delivery;
  private readonly subscriptions: Subscriptions;
  private readonly health: HubHealth;

  constructor(sql: SqlLike, config: HubConfig, opts: { transport: Transport; now?: () => number; version?: string }) {
    this.config = config;
    this.ctx = new HubContext(sql, config, opts, (capability) => {
      if (this.ctx.types.has("tasks.available")) return this.publish(HUB, "tasks.available", { capability }).cursor;
    });
    this.board = this.ctx.board;
    this.walker = new Walker(this.ctx);
    const schedules = new Schedules(this.ctx);
    this.limits = new Limits(this.ctx);
    this.sockets = new Sockets(this.ctx, this.limits);
    this.delivery = new Delivery(this.ctx, this.limits, schedules);
    this.subscriptions = new Subscriptions(this.ctx, this.delivery);
    this.health = new HubHealth(this.ctx, this.subscriptions, this.delivery, this.sockets, schedules);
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

  publish(source: string, name: string, data: unknown, to?: string) {
    return this.delivery.publish(source, name, data, to);
  }

  /** つないでおく socket の受け手。 */
  socketWanted(): string[] {
    return this.sockets.wanted();
  }

  /** 受け手から結果が来た。受付番号を返す (ack に使う)。 */
  socketResult(p: string, data: unknown): string {
    return this.sockets.result(p, data);
  }

  noteSocketError(p: string, error: string) {
    return this.sockets.noteError(p, error);
  }

  /** つながり具合を残す (点検と events_status に出る)。 */
  noteSocket(p: string, up: boolean, error?: string) {
    return this.sockets.note(p, up, error);
  }

  /** 何かが変わるか ms たつまで待つ (Durable Object の中で、次の出来事を待つあいだ他の呼び出しを止めない)。 */
  changed(ms: number): Promise<void> {
    return this.ctx.changed(ms);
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
    const all = [this.delivery.nextDue(), this.walker.due()].filter((t): t is number => t !== null);
    return all.length ? Math.min(...all) : null;
  }

  async runDue(): Promise<number | null> {
    await this.delivery.runDue();
    this.walker.run();
    return this.nextDue();
  }

  async selfCheck(): Promise<Health> {
    return this.health.selfCheck();
  }

  /** 購読と警報の一覧 (events_status ツール)。秘密と url の道は返さない。 */
  status(p: string, all: boolean) {
    return this.health.status(p, all);
  }
}
