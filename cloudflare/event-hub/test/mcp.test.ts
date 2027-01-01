import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMessage } from "../hub/mcp.ts";
import { Hub } from "../hub/core.ts";
import { clock, drain, fakeReceiver, makeHub, memorySql, subParams, testConfig } from "./helpers.ts";

const call = (hub: Parameters<typeof handleMessage>[0], p: string, method: string, params: unknown = {}, headers: Record<string, string> = {}) =>
  handleMessage(hub, p, { jsonrpc: "2.0", id: 1, method, params: params as Record<string, unknown> }, new Headers(headers)) as Promise<Record<string, any>>;

test("initialize and server/discover advertise the events extension", async () => {
  const { hub } = makeHub();
  const init = await call(hub, "reader", "initialize", { protocolVersion: "2025-06-18" });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.capabilities.events, {});
  assert.ok(init.result.capabilities.extensions["io.modelcontextprotocol/events"]);
  const unknown = await call(hub, "reader", "initialize", { protocolVersion: "1999-01-01" });
  assert.equal(unknown.result.protocolVersion, "2025-11-25");
  const d = await call(hub, "reader", "server/discover");
  assert.equal(d.result.resultType, "complete");
  assert.ok(d.result.supportedVersions.includes("2026-07-28"));
});

test("notifications get no response", async () => {
  const { hub } = makeHub();
  assert.equal(await handleMessage(hub, "reader", { jsonrpc: "2.0", method: "notifications/initialized" }, new Headers()), null);
});

test("events/list shows only readable types", async () => {
  const { hub } = makeHub();
  const pub = await call(hub, "pub", "events/list");
  assert.deepEqual(pub.result.events.map((e: { name: string }) => e.name), ["doc.updated", "run.finished"]);
  assert.deepEqual(pub.result.events[0].delivery, ["webhook"]);
});

test("events/subscribe through JSON-RPC, with Mcp-Name checks", async () => {
  const { hub } = makeHub();
  const ok = await call(hub, "reader", "events/subscribe", subParams(), { "mcp-name": "doc.updated" });
  assert.ok(ok.result.id);
  const bad = await call(hub, "reader", "events/subscribe", subParams(), { "mcp-name": "run.finished" });
  assert.equal(bad.error.code, -32020);
  const missing = await call(hub, "reader", "events/subscribe", subParams({ name: "zzz" }));
  assert.equal(missing.error.code, -32023);
  const unsub = await call(hub, "reader", "events/unsubscribe", subParams());
  assert.equal(unsub.result.resultType, "complete");
});

test("tools: publish only where allowed, recent where readable, status for everyone", async () => {
  const { hub } = makeHub();
  const pubTools = await call(hub, "pub", "tools/list");
  assert.deepEqual(pubTools.result.tools.map((t: { name: string }) => t.name), ["events_publish", "events_recent", "events_status",
    "tasks_submit", "tasks_status", "tasks_troubles", "tasks_cancel", "tasks_verdict", "tasks_answer", "tasks_claim", "tasks_renew", "tasks_finish", "tasks_operation"]);
  assert.deepEqual(pubTools.result.tools[0].inputSchema.properties.to.enum, ["reader"]);
  const done = await call(hub, "pub", "tools/call", { name: "events_publish", arguments: { name: "doc.updated", data: { doc: "a", rev: 1 } } });
  assert.ok(done.result.structuredContent.eventId);
  const refused = await call(hub, "pub", "tools/call", { name: "events_publish", arguments: { name: "doc.updated", data: { doc: "a" } } });
  assert.equal(refused.result.isError, true);
  const extra = await call(hub, "pub", "tools/call", { name: "events_publish", arguments: { name: "doc.updated", data: {}, note: "x" } });
  assert.equal(extra.result.isError, true);
  const st = await call(hub, "reader", "tools/call", { name: "events_status", arguments: {} });
  assert.ok(Array.isArray(st.result.structuredContent.subscriptions));
  const unknownTool = await call(hub, "reader", "tools/call", { name: "events_publish", arguments: { name: "run.finished", data: { routine: "x" } } });
  assert.equal(unknownTool.result.isError, true); // reader は doc.updated しか出せない
  const recent = await call(hub, "reader", "tools/call", { name: "events_recent", arguments: { name: "doc.updated" } });
  assert.equal(recent.result.structuredContent.events.length, 1);
  const recentExtra = await call(hub, "reader", "tools/call", { name: "events_recent", arguments: { note: "x" } });
  assert.equal(recentExtra.result.isError, true);
  const missing = await call(hub, "reader", "nope");
  assert.equal(missing.error.code, -32601);
});

test("every result carries resultType, and lists carry ttlMs and cacheScope, as 2026-07-28 requires (the portal rejects results without them)", async () => {
  const { hub } = makeHub();
  const meta = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } };
  for (const [method, params] of [["tools/list", meta], ["ping", meta], ["events/list", meta], ["initialize", { protocolVersion: "2025-06-18" }]] as const) {
    const r = await call(hub, "pub", method, params);
    assert.equal(r.result.resultType, "complete", method);
  }
  for (const method of ["tools/list", "resources/list", "prompts/list", "server/discover"]) {
    const r = await call(hub, "pub", method, meta);
    assert.equal(typeof r.result.ttlMs, "number", method);
    assert.ok(r.result.ttlMs >= 0, method);
    assert.equal(r.result.cacheScope, "private", method);
  }
});

test("calls are counted per entry, and the last refused call is kept for events_status", async () => {
  const { hub } = makeHub();
  await call(hub, "reader", "events/list");
  const bad = await call(hub, "reader", "events/subscribe", subParams({ name: "zzz" }));
  assert.ok(bad.error);
  const s = hub.status("reader", false) as { calls: Record<string, { today: Record<string, number>; lastError: { method: string } | null }> };
  assert.equal(s.calls.reader.today["events/list"], 1);
  assert.equal(s.calls.reader.today["events/subscribe"], 1);
  assert.equal(s.calls.reader.lastError?.method, "events/subscribe");
  assert.deepEqual(Object.keys(s.calls), ["reader"]);
});

const tool = (hub: Parameters<typeof handleMessage>[0]) => async (p: string, name: string, args: Record<string, unknown>) =>
  (await call(hub, p, "tools/call", { name: "tasks_" + name, arguments: args })).result;

test("a worker takes an unaddressed task through MCP; arguments are checked against the schema", async () => {
  const { hub } = makeHub(), t = tool(hub);
  const list = (await call(hub, "reader", "tools/list")).result.tools.map((x: { name: string }) => x.name).filter((n: string) => n.startsWith("tasks_"));
  assert.deepEqual(list, ["tasks_claim", "tasks_renew", "tasks_finish", "tasks_operation"]);
  assert.equal((await t("reader", "submit", { key: "x", title: "x", body: "x" })).isError, true);
  const input = { key: "fixture", title: "fixture", body: "body", checks: [{ id: "ok", text: "t" }] };
  for (const bad of [{ checks: [{ id: "Bad id", text: "t" }] }, { maxRepairs: 9 }, { minutes: 0 }, { verify: "self" }, { reviewOf: "x" }])
    assert.equal((await t("pub", "submit", { ...input, ...bad })).isError, true, JSON.stringify(bad));
  const { taskId } = (await t("pub", "submit", input)).structuredContent;
  const { task } = (await t("reader", "claim", {})).structuredContent;
  assert.equal(task.taskId, taskId);
  assert.equal((await t("pub", "claim", {})).structuredContent.task, null);
  assert.ok((await t("reader", "renew", { requestId: task.requestId, next: "確かめる" })).structuredContent.renewed);
  assert.equal((await t("reader", "operation", { taskId, key: "x", state: "begin" })).isError, true); // 取った人は受付番号で記録する
  assert.ok((await t("pub", "operation", { taskId, key: "x", state: "begin" })).structuredContent.proceed);
  const checks = [{ id: "ok", ok: true, evidence: "e" }];
  assert.ok((await t("reader", "finish", { requestId: task.requestId, result: "done", summary: "ok", checks })).structuredContent.accepted);
  assert.equal((await t("pub", "status", { taskId })).structuredContent.state, "review");
  assert.equal((await t("pub", "verdict", { taskId, checks })).structuredContent.state, "done");
});

test("waitSeconds returns as soon as the state or the stage changes, and not later than asked", async () => {
  const { hub } = makeHub(), t = tool(hub);
  const { taskId } = (await t("pub", "submit", { key: "k", title: "t", body: "b" })).structuredContent;
  const started = Date.now(), waiting = t("pub", "status", { taskId, waitSeconds: 5 });
  setTimeout(() => void t("reader", "claim", {}), 50);
  assert.equal((await waiting).structuredContent.state, "working");
  assert.ok(Date.now() - started < 2000);
  const t0 = Date.now();
  assert.equal((await t("pub", "status", { taskId, waitSeconds: 1 })).structuredContent.state, "working");
  assert.ok(Date.now() - t0 >= 900);
  assert.equal((await t("pub", "status", { taskId, waitSeconds: 99 })).isError, true);
});

function noticeHub() {
  const cfg = testConfig(), str = { type: "string" as const, maxLength: 80 };
  cfg.eventTypes.push({ name: "tasks.available", description: "fixture", inputSchema: { type: "object", additionalProperties: false, properties: {} },
    payloadSchema: { type: "object", additionalProperties: false, properties: { capability: str } } });
  cfg.principals.find((x) => x.name === "reader")!.canRead.push("tasks.available");
  const c = clock(), sql = memorySql();
  return { c, sql, hub: new Hub(sql, cfg, { transport: fakeReceiver().transport, now: c.now }) };
}

test("delivery and empty or accepted claims have separate cursors and private traces", async () => {
  const { hub, c } = noticeHub(), t = tool(hub);
  await hub.subscribe("reader", subParams({ name: "tasks.available" }));
  hub.board.submit("pub", { key: "a", title: "private", body: "private" });
  await drain(hub, c);
  const cursor = hub.status("reader", false).taskDeliveries[0]!.cursor;
  const runId = "12345678-1234-1234-1234-123456789abc";
  const { task, claimId } = (await t("reader", "claim", { triggerCursor: cursor, runId })).structuredContent;
  assert.ok((await t("reader", "finish", { requestId: task.requestId, result: "done", summary: "secret" })).structuredContent.accepted);
  const trace = hub.status("reader", false).taskTrace;
  assert.equal(trace.length, 2);
  for (const row of trace) assert.deepEqual([row.claimId, row.triggerDelivered, row.taskCursor, row.runId], [claimId, true, cursor, runId]);
  assert.ok(!JSON.stringify(trace).includes("secret"));
  await t("reader", "claim", { triggerCursor: "99999999" });
  assert.equal(hub.status("reader", false).taskTrace[0]!.triggerDelivered, false);
  assert.deepEqual(hub.status("pub", false).taskTrace, []);
});

test("a later delivery cannot confirm an earlier claim", () => {
  const { hub, c, sql } = noticeHub();
  hub.board.submit("pub", { key: "test", title: "title", body: "body" });
  const { task } = hub.board.claimWithTrace("reader", ["general"], undefined, "1", undefined);
  c.add(1);
  sql.exec("INSERT INTO task_delivery VALUES(?,?,?)", "reader", 1, c.now());
  c.add(1);
  hub.board.finish("reader", { requestId: task!.requestId, result: "done", summary: "ok" });
  assert.deepEqual(hub.status("reader", false).taskTrace.map((r) => r.triggerDelivered), [false, false]);
});

test("taskTrace keeps the real claim and finish through a hundred empty polls", async () => {
  const { hub, clock: c } = makeHub(), t = tool(hub);
  hub.board.submit("pub", { key: "a", title: "private", body: "private" });
  const { task, claimId } = (await t("reader", "claim", {})).structuredContent;
  const requestId = task.requestId;
  assert.ok((await t("reader", "finish", { requestId, result: "done", summary: "secret" })).structuredContent.accepted);
  // 64 秒ごとに取りに来て、100 回続けて空だった。
  let claim: string | undefined, at = 0;
  for (let i = 0; i < 100; i++) {
    c.add(64_000);
    const got = (await t("reader", "claim", {})).structuredContent;
    assert.equal(got.task, null);
    claim = got.claimId; at = c.now();
  }
  const trace = hub.status("reader", false).taskTrace;
  // 空振りは最後の 1 件だけ。その前の取得と終了は見えたままで、空だったことはその行の時刻で分かる。
  assert.deepEqual(trace.map((r) => r.outcome), ["empty", "done", "claimed"]);
  assert.deepEqual([trace[0]!.claimId, trace[0]!.ts], [claim, at]);
  assert.deepEqual([trace[1]!.requestId, trace[2]!.requestId, trace[2]!.claimId], [requestId, requestId, claimId]);
  assert.ok(!JSON.stringify(trace).includes("secret"));
  // 空振りのあとに実際に取得・終了しても、最後の空振りは 1 件だけ残る。ほかの主体には映らない。
  hub.board.submit("pub", { key: "b", title: "private", body: "private" });
  const next = (await t("reader", "claim", {})).structuredContent.task;
  assert.ok((await t("reader", "finish", { requestId: next.requestId, result: "done", summary: "secret" })).structuredContent.accepted);
  const after = hub.status("reader", false).taskTrace;
  assert.deepEqual(after.map((r) => r.outcome), ["done", "claimed", "empty", "done", "claimed"]);
  assert.deepEqual([after[2]!.claimId, after[2]!.ts], [claim, at]);
  assert.deepEqual(hub.status("pub", false).taskTrace, []);
});

test("書き方の間違いは、返事だけで直せる", async () => {
  const { hub } = makeHub(), base = { key: "k", title: "t", body: "b" }, checks = [{ id: "ok", text: "動く" }];
  const go = async (a: object) => (await call(hub, "pub", "tools/call", { name: "tasks_submit", arguments: { ...base, ...a } })).result.content[0].text as string;
  for (const [args, hint] of [
    [{ category: "bug" }, /debugging・refactor/], [{ template: "比較" }, /standard・investigate・compare/], [{ checks: [{ id: "動く", text: "x" }] }, /a-z/], [{ checks, minutes: 9999 }, /1440 まで/],
    [{ checks, stage: "x" }, /使えるのは key・title・body/], [{ verify: "other" }, /checks に書く/], [{ checks, verifyCapability: "glm" }, /verify も書く/],
    [{ checks, flow: { start: "a", stages: [{ id: "a", kind: "作る", next: [] }] } }, /investigate・work/],
  ] as [object, RegExp][]) assert.match(await go(args), hint);
  assert.match(await go({ checks: [] }), /taskId/); // 空は条件なしと同じ
  assert.match(await go({ checks }), /key を変える/);
});
