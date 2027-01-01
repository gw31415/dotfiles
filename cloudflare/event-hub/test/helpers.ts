// テスト用の道具: node:sqlite で Durable Object の sql.exec と同じ形を作り、時計と受け口を偽物にする。
import { DatabaseSync } from "node:sqlite";
import { Hub, type SqlLike, type Transport } from "../hub/core.ts";
import type { HubConfig } from "../hub/types.ts";

export function memorySql(): SqlLike {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

export interface Call { url: string; headers: Record<string, string>; body: string; json: Record<string, unknown> }

/** 受け口の偽物。verification には challenge を返し、ほかは status() の値を返す。 */
export function fakeReceiver() {
  const calls: Call[] = [];
  const state = { status: 200, verifyStatus: 200, echo: true as boolean, throws: null as string | null };
  const transport: Transport = async (url, init) => {
    const json = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ url, headers: init.headers, body: init.body, json });
    if (state.throws) throw new Error(state.throws);
    if (json.type === "verification") {
      return { status: state.verifyStatus, text: async () => JSON.stringify({ challenge: state.echo ? json.challenge : "nope" }) };
    }
    return { status: state.status, text: async () => "" };
  };
  return { calls, state, transport, events: () => calls.filter((c) => c.json.type !== "verification") };
}

export function clock(start = Date.parse("2026-12-16T00:00:00Z")) {
  const c = { t: start, now: () => c.t, add: (ms: number) => { c.t += ms; } };
  return c;
}

export const SECRET = "whsec_" + Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
export const SECRET2 = "whsec_" + Buffer.from("fedcba9876543210fedcba9876543210").toString("base64");

/** 環境に依存しない試しの設定。 */
export function testConfig(over: Partial<HubConfig> = {}): HubConfig {
  const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", additionalProperties: false, required, properties: props });
  const str = { type: "string", maxLength: 40 };
  return {
    serverInfo: { name: "test-hub", version: "0" },
    accessTeamDomain: "https://team.example.com",
    ownerEmailEnv: "OWNER",
    timeZoneOffsetMinutes: 540,
    retentionDays: 14,
    batchWindowMs: 5_000,
    retryScheduleMs: [30_000, 120_000],
    defaultTtlMs: 86_400_000,
    maxTtlMs: 86_400_000,
    verificationTtlMs: 86_400_000,
    canaryIntervalMs: 3_600_000,
    backlogAlertMs: 3_600_000,
    callbackHosts: ["hooks.example.com", "*.example.net"],
    eventTypes: [
      { name: "doc.updated", description: "d", inputSchema: obj({ doc: str }), payloadSchema: obj({ doc: str, rev: { type: "integer" } }, ["doc", "rev"]),
        filterKeys: ["doc"], dedupe: { windowMs: 60_000, keys: ["doc"] } },
      { name: "run.finished", description: "r", inputSchema: obj({}), payloadSchema: obj({ routine: str }, ["routine"]) },
      { name: "hub.canary", description: "c", inputSchema: obj({}), payloadSchema: obj({ sentAt: { type: "string", format: "date-time" }, nonce: str }, ["sentAt", "nonce"]) },
      { name: "hub.alert.opened", description: "a", inputSchema: obj({}), payloadSchema: obj({ alert: { type: "string", maxLength: 120 }, since: { type: "string", format: "date-time" } }), alert: true, to: "forbidden" },
      { name: "hub.alert.closed", description: "a", inputSchema: obj({}), payloadSchema: obj({ alert: { type: "string", maxLength: 120 }, since: { type: "string", format: "date-time" } }), alert: true, to: "forbidden" },
    ],
    principals: [
      { name: "pub", path: "/mcp", audienceEnv: "AUD_PUB", profile: "spec", admin: true, tasks: "submit", canRead: ["doc.updated", "run.finished"],
        canPublish: [{ name: "doc.updated" }, { name: "run.finished" }, { name: "hub.canary", to: ["reader"] }] },
      { name: "reader", path: "/r/mcp", audienceEnv: "AUD_R", profile: "openai",
        canRead: ["doc.updated", "run.finished", "hub.canary", "hub.alert.opened", "hub.alert.closed"], canPublish: [{ name: "doc.updated" }], tasks: "work",
        limits: { burst: 3, refillPerMinute: 1, perDay: 5, alertsPerDay: 2 } },
    ],
    deadlines: [],
    expectedSubscriptions: [],
    ...over,
  };
}

export function makeHub(over: Partial<HubConfig> = {}) {
  const c = clock(), r = fakeReceiver();
  const hub = new Hub(memorySql(), testConfig(over), { transport: r.transport, now: c.now });
  return { hub, clock: c, recv: r };
}

/** 期日の来た配信を、時計を進めながらすべて終わらせる (上限まで)。 */
export async function drain(hub: Hub, c: { t: number }, maxMs = 10 * 60_000) {
  const end = c.t + maxMs;
  for (let i = 0; i < 1000; i++) {
    const next = await hub.runDue();
    if (next === null || next > end) return;
    if (next > c.t) c.t = next;
  }
}

export const subParams = (over: Record<string, unknown> = {}) => ({
  name: "doc.updated", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.example.com/in", secret: SECRET }, ...over,
});
