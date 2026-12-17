// ハブの本体。Durable Object の SQLite (と同じ形の exec を持つもの) の上で動く。
// 受け手・出し手・種類・上限は HubConfig から受け取り、ここには環境に依存する値を置かない。
import { HubContext, type Health, type SqlLike, type Transport } from "./context.ts";
import { Delivery } from "./delivery.ts";
import { HubHealth } from "./health.ts";
import { Limits } from "./limits.ts";
import { Requests } from "./requests.ts";
import { Subscriptions } from "./subscriptions.ts";
import type { HubConfig, Principal } from "./types.ts";

export { ERR, HUB, RpcError } from "./context.ts";
export type { Health, Problem, SqlLike, Transport, TransportResponse } from "./context.ts";

export class Hub {
  readonly config: HubConfig;
  private readonly ctx: HubContext;
  private readonly limits: Limits;
  private readonly requests: Requests;
  private readonly delivery: Delivery;
  private readonly subscriptions: Subscriptions;
  private readonly health: HubHealth;

  constructor(sql: SqlLike, config: HubConfig, opts: { transport: Transport; now?: () => number }) {
    this.config = config;
    this.ctx = new HubContext(sql, config, opts);
    this.limits = new Limits(this.ctx);
    this.requests = new Requests(this.ctx, this.limits);
    this.delivery = new Delivery(this.ctx, this.limits, this.requests);
    this.subscriptions = new Subscriptions(this.ctx, this.delivery);
    this.health = new HubHealth(this.ctx, this.subscriptions, this.delivery, this.requests, this.limits);
  }

  day(ms = this.ctx.now()): string {
    return this.limits.day(ms);
  }

  principal(name: string): Principal | undefined {
    return this.ctx.principals.get(name);
  }

  noteRpc(principal: string, method: string, error?: string) {
    return this.limits.noteRpc(principal, method, error);
  }

  listEvents(p: string) {
    return this.subscriptions.listEvents(p);
  }

  subscribe(p: string, params: Record<string, unknown>) {
    return this.subscriptions.subscribe(p, params);
  }

  unsubscribe(p: string, params: Record<string, unknown>) {
    return this.subscriptions.unsubscribe(p, params);
  }

  publish(source: string, name: string, data: unknown, to?: string) {
    return this.delivery.publish(source, name, data, to);
  }

  socketWanted(): string[] {
    return this.requests.socketWanted();
  }

  openJobs(p: string): { eventId: string; name: string; data: unknown; state: string }[] {
    return this.requests.openJobs(p);
  }

  jobAccepted(p: string, requestId: string) {
    return this.requests.jobAccepted(p, requestId);
  }

  socketResult(p: string, name: string, data: unknown): string {
    return this.requests.socketResult(this.delivery, p, name, data);
  }

  noteSocketError(p: string, error: string) {
    return this.requests.noteSocketError(p, error);
  }

  noteSocket(p: string, up: boolean, error?: string) {
    return this.requests.noteSocket(p, up, error);
  }

  changed(ms: number): Promise<void> {
    return this.requests.changed(ms);
  }

  canRequest(p: string): boolean {
    return this.requests.canRequest(p);
  }

  requestStatus(p: string, requestId: unknown) {
    return this.requests.requestStatus(p, requestId);
  }

  requestResult(p: string, requestId: unknown) {
    return this.requests.requestResult(p, requestId);
  }

  cancelRequest(p: string, requestId: unknown) {
    return this.requests.cancelRequest(this.delivery, p, requestId);
  }

  recent(p: string, args: Record<string, unknown>) {
    return this.delivery.recent(p, args);
  }

  nextDue(): number | null {
    return this.delivery.nextDue();
  }

  runDue(): Promise<number | null> {
    return this.delivery.runDue();
  }

  selfCheck(): Promise<Health> {
    return this.health.selfCheck();
  }

  status(p: string, all: boolean) {
    return this.health.status(p, all);
  }
}
