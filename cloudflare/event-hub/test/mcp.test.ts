import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMessage } from "../hub/mcp.ts";
import { makeHub, subParams } from "./helpers.ts";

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
  assert.deepEqual(pubTools.result.tools.map((t: { name: string }) => t.name), ["events_publish", "events_recent", "events_status"]);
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
