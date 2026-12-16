import { test } from "node:test";
import assert from "node:assert/strict";
import { ERR, RpcError } from "../hub/core.ts";
import { verifySignature } from "../hub/webhook.ts";
import { Hub } from "../hub/core.ts";
import { clock, drain, fakeReceiver, makeHub, memorySql, SECRET, SECRET2, subParams, testConfig } from "./helpers.ts";

const rpcCode = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { assert.ok(e instanceof RpcError, String(e)); return e.code; }
  assert.fail("expected an error");
};

test("subscribe verifies the callback, then a publish is delivered signed", async () => {
  const { hub, clock, recv } = makeHub();
  const res = await hub.subscribe("reader", subParams());
  assert.equal(recv.calls.length, 1);
  assert.equal(recv.calls[0]!.json.type, "verification");
  assert.match(recv.calls[0]!.headers["webhook-id"]!, /^msg_verification_/);
  assert.ok(res.id.startsWith("sub_"));
  assert.equal(res.truncated, false);
  assert.ok(res.refreshBefore);

  const pub = hub.publish("pub", "doc.updated", { doc: "a", rev: 1 });
  await hub.runDue();
  const ev = recv.events();
  assert.equal(ev.length, 1);
  const call = ev[0]!;
  assert.equal(call.json.eventId, pub.eventId);
  assert.equal(call.json.name, "doc.updated");
  assert.deepEqual(call.json.data, { doc: "a", rev: 1 });
  assert.equal(call.json.cursor, pub.cursor);
  // openai の受け手は webhook-id = eventId
  assert.equal(call.headers["webhook-id"], pub.eventId);
  assert.equal(call.headers["x-mcp-subscription-id"], res.id);
  assert.ok(await verifySignature(SECRET, new Headers(call.headers), call.body, Math.floor(clock.t / 1000)));
  assert.equal(await verifySignature(SECRET2, new Headers(call.headers), call.body, Math.floor(clock.t / 1000)), false);
});

test("subscribe is idempotent and does not re-verify within the cache", async () => {
  const { hub, recv } = makeHub();
  const a = await hub.subscribe("reader", subParams());
  const b = await hub.subscribe("reader", subParams());
  assert.equal(a.id, b.id);
  assert.equal(recv.calls.length, 1);
  const c = await hub.subscribe("reader", subParams({ arguments: { doc: "x" } }));
  assert.notEqual(c.id, a.id);
});

test("verification failures map to the profile's error code and reason", async () => {
  const { hub, recv } = makeHub();
  recv.state.echo = false;
  const code = await rpcCode(hub.subscribe("reader", subParams()));
  assert.equal(code, ERR.callbackOpenAI);
  recv.state.echo = true; recv.state.verifyStatus = 500;
  try { await hub.subscribe("pub", subParams()); assert.fail(); } catch (e) {
    assert.equal((e as RpcError).code, ERR.callbackSpec);
    assert.deepEqual((e as RpcError).data, { reason: "http_5xx" });
  }
  recv.state.verifyStatus = 200; recv.state.throws = "The operation was aborted due to timeout";
  try { await hub.subscribe("pub", subParams()); assert.fail(); } catch (e) { assert.deepEqual((e as RpcError).data, { reason: "timeout" }); }
});

test("subscribe rejects bad input", async () => {
  const { hub } = makeHub();
  assert.equal(await rpcCode(hub.subscribe("reader", subParams({ name: "nope" }))), ERR.notFound);
  assert.equal(await rpcCode(hub.subscribe("pub", subParams({ name: "hub.canary" }))), ERR.notFound); // 読めない種類
  assert.equal(await rpcCode(hub.subscribe("reader", subParams({ arguments: { other: 1 } }))), ERR.invalidParams);
  assert.equal(await rpcCode(hub.subscribe("reader", subParams({ delivery: { mode: "poll" } }))), ERR.unsupported);
  for (const url of ["http://hooks.example.com/x", "https://evil.example.org/x", "https://127.0.0.1/x", "https://hooks.example.com:8443/x", "https://u:p@hooks.example.com/x", "https://localhost/x"]) {
    assert.equal(await rpcCode(hub.subscribe("reader", subParams({ delivery: { mode: "webhook", url, secret: SECRET } }))), ERR.invalidParams, url);
  }
  assert.equal(await rpcCode(hub.subscribe("reader", subParams({ delivery: { mode: "webhook", url: "https://a.example.net/x", secret: "whsec_short" } }))), ERR.invalidParams);
  // ワイルドカードの下のホストは通る
  await hub.subscribe("reader", subParams({ delivery: { mode: "webhook", url: "https://a.example.net/x", secret: SECRET } }));
});

test("filter arguments limit what is delivered", async () => {
  const { hub, clock, recv } = makeHub();
  await hub.subscribe("reader", subParams({ arguments: { doc: "a" } }));
  hub.publish("pub", "doc.updated", { doc: "b", rev: 1 });
  hub.publish("pub", "doc.updated", { doc: "a", rev: 1 });
  await drain(hub, clock);
  assert.deepEqual(recv.events().map((c) => (c.json.data as { doc: string }).doc), ["a"]);
});

test("events in the batch window go out together, one by one, after the window", async () => {
  const { hub, clock, recv } = makeHub();
  await hub.subscribe("reader", subParams({ name: "run.finished" }));
  hub.publish("pub", "run.finished", { routine: "one" });
  await hub.runDue();
  assert.equal(recv.events().length, 1);
  clock.add(1000);
  hub.publish("pub", "run.finished", { routine: "two" });
  clock.add(1000);
  hub.publish("pub", "run.finished", { routine: "three" });
  const next = await hub.runDue();
  assert.equal(recv.events().length, 1, "waits for the window");
  assert.equal(next, clock.t - 2000 + 5000);
  clock.t = next!;
  await hub.runDue();
  assert.deepEqual(recv.events().map((c) => (c.json.data as { routine: string }).routine), ["one", "two", "three"]);
});

test("token bucket and daily cap hold back runaway volume", async () => {
  const { hub, clock, recv } = makeHub();
  await hub.subscribe("reader", subParams({ name: "run.finished" }));
  // 窓が過ぎるたびに 1 件。burst 3 を使い切ったら 1 分に 1 回。
  for (let i = 0; i < 4; i++) {
    hub.publish("pub", "run.finished", { routine: `r${i}` });
    await hub.runDue();
    clock.add(6000);
  }
  assert.equal(recv.events().length, 3);
  const next = hub.nextDue();
  assert.ok(next && next > clock.t, "waits for a token");
  clock.t = next!;
  await hub.runDue();
  assert.equal(recv.events().length, 4);
  // 1 日 5 件まで
  for (let i = 0; i < 3; i++) { clock.add(120_000); hub.publish("pub", "run.finished", { routine: `x${i}` }); await hub.runDue(); }
  assert.equal(recv.events().length, 5);
  const health = await hub.selfCheck();
  assert.ok(health.problems.some((p) => p.key === "rate_limited:reader"));
  assert.ok(health.today.reader!.limited! >= 1);
});

test("alerts use their own pool", async () => {
  const { hub, clock, recv } = makeHub();
  await hub.subscribe("reader", subParams({ name: "run.finished" }));
  await hub.subscribe("reader", subParams({ name: "hub.alert.opened" }));
  for (let i = 0; i < 5; i++) { hub.publish("pub", "run.finished", { routine: `r${i}` }); clock.add(6000); await hub.runDue(); }
  hub.publish("hub", "hub.alert.opened", { alert: "x", since: new Date(clock.t).toISOString() });
  await hub.runDue();
  assert.ok(recv.events().some((c) => c.json.name === "hub.alert.opened"));
});

test("failed deliveries retry with backoff and keep order; recovery clears the failure", async () => {
  const { hub, clock, recv } = makeHub();
  await hub.subscribe("pub", subParams({ name: "run.finished" }));
  recv.state.status = 503;
  hub.publish("reader", "doc.updated", { doc: "a", rev: 1 }); // 別の種類: 関係ない
  hub.publish("pub", "run.finished", { routine: "own" }); // 自分の出したものは届かない
  assert.equal(hub.nextDue(), null);
  // reader には run.finished を出す権利が無い
  await assert.rejects(async () => hub.publish("reader", "run.finished", { routine: "x" }));
  const hub2 = makeHub();
  await hub2.hub.subscribe("reader", subParams({ name: "run.finished" }));
  hub2.recv.state.status = 503;
  hub2.hub.publish("pub", "run.finished", { routine: "1" });
  hub2.hub.publish("pub", "run.finished", { routine: "2" });
  const n1 = await hub2.hub.runDue();
  assert.equal(n1, hub2.clock.t + 30_000);
  const st = hub2.hub.status("reader", false).subscriptions[0]!;
  assert.equal(st.active, false);
  assert.equal(st.lastError, "http_5xx");
  hub2.clock.t = n1!;
  const n2 = await hub2.hub.runDue();
  assert.equal(n2, hub2.clock.t + 120_000);
  hub2.recv.state.status = 200;
  hub2.clock.t = n2!;
  await hub2.hub.runDue();
  const routines = hub2.recv.events().map((c) => (c.json.data as { routine: string }).routine);
  assert.deepEqual(routines.slice(-2), ["1", "2"]);
  assert.equal(hub2.hub.status("reader", false).subscriptions[0]!.active, true);
  void clock; void recv;
});

test("spec profile reuses the webhook-id across retries; timestamp and signature are fresh", async () => {
  const { hub, clock, recv } = makeHub();
  await hub.subscribe("pub", subParams({ name: "run.finished" }));
  recv.state.status = 500;
  hub.publish("reader", "doc.updated", { doc: "a", rev: 1 });
  // pub は run.finished を読める。reader は出せないので、ハブ自身から入れる代わりに pub2 を使わず直接 hub として出す。
  hub.publish("hub", "run.finished", { routine: "z" });
  await hub.runDue();
  clock.add(30_000);
  recv.state.status = 200;
  await hub.runDue();
  const [a, b] = recv.events();
  assert.ok(a && b);
  assert.match(a.headers["webhook-id"]!, /^msg_/);
  assert.equal(a.headers["webhook-id"], b.headers["webhook-id"]);
  assert.notEqual(a.headers["webhook-timestamp"], b.headers["webhook-timestamp"]);
  assert.notEqual(a.headers["webhook-signature"], b.headers["webhook-signature"]);
});

test("410 removes the subscription, 413 skips the event", async () => {
  const { hub, clock, recv } = makeHub();
  await hub.subscribe("reader", subParams({ name: "run.finished" }));
  recv.state.status = 413;
  hub.publish("pub", "run.finished", { routine: "big" });
  await hub.runDue();
  recv.state.status = 200;
  clock.add(6000);
  hub.publish("pub", "run.finished", { routine: "next" });
  await hub.runDue();
  assert.deepEqual(recv.events().map((c) => (c.json.data as { routine: string }).routine), ["big", "next"]);
  recv.state.status = 410;
  clock.add(6000);
  hub.publish("pub", "run.finished", { routine: "gone" });
  await hub.runDue();
  assert.equal(hub.status("reader", false).subscriptions.length, 0);
});

test("dedupe drops an older undelivered event with the same key", async () => {
  const { hub, clock, recv } = makeHub();
  await hub.subscribe("reader", subParams());
  hub.publish("pub", "doc.updated", { doc: "a", rev: 1 });
  await hub.runDue();
  clock.add(1000);
  hub.publish("pub", "doc.updated", { doc: "a", rev: 2 });
  hub.publish("pub", "doc.updated", { doc: "a", rev: 3 });
  hub.publish("pub", "doc.updated", { doc: "b", rev: 1 });
  await drain(hub, clock);
  assert.deepEqual(recv.events().map((c) => `${(c.json.data as { doc: string }).doc}${(c.json.data as { rev: number }).rev}`), ["a1", "a3", "b1"]);
});

test("publish checks permissions, recipients and payload", () => {
  const { hub } = makeHub();
  const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as RpcError).code; } return 0; };
  assert.equal(code(() => hub.publish("reader", "run.finished", { routine: "x" })), ERR.forbidden);
  assert.equal(code(() => hub.publish("pub", "doc.updated", { doc: "a" })), ERR.invalidParams);
  assert.equal(code(() => hub.publish("pub", "doc.updated", { doc: "a", rev: 1, note: "do this" })), ERR.invalidParams);
  assert.equal(code(() => hub.publish("pub", "doc.updated", { doc: "a", rev: 1 }, "reader")), ERR.forbidden);
  assert.equal(code(() => hub.publish("pub", "nope", {})), ERR.notFound);
  assert.equal(code(() => hub.publish("hub", "hub.alert.opened", { alert: "x", since: "2026-12-16T00:00:00Z" }, "reader")), ERR.invalidParams);
  assert.ok(hub.publish("pub", "hub.canary", { sentAt: "2026-12-16T00:00:00Z", nonce: "abc" }, "reader").eventId);
});

test("recipient-addressed events reach only that recipient", async () => {
  const { hub, recv } = makeHub();
  await hub.subscribe("reader", subParams({ name: "hub.canary" }));
  hub.publish("pub", "hub.canary", { sentAt: "2026-12-16T00:00:00Z", nonce: "abc" }, "reader");
  await hub.runDue();
  assert.equal(recv.events().length, 1);
});

test("cursor replays from a point and reports truncation", async () => {
  const { hub, clock, recv } = makeHub();
  const a = hub.publish("pub", "run.finished", { routine: "1" });
  hub.publish("pub", "run.finished", { routine: "2" });
  const res = await hub.subscribe("reader", subParams({ name: "run.finished", cursor: String(Number(a.cursor) - 1) }));
  assert.equal(res.truncated, false);
  await drain(hub, clock);
  assert.deepEqual(recv.events().map((c) => (c.json.data as { routine: string }).routine), ["1", "2"]);
  // 新しい購読 (cursor なし) は今から
  const fresh = makeHub();
  fresh.hub.publish("pub", "run.finished", { routine: "old" });
  await fresh.hub.subscribe("reader", subParams({ name: "run.finished" }));
  await fresh.hub.runDue();
  assert.equal(fresh.recv.events().length, 0);
  assert.equal(await rpcCode(fresh.hub.subscribe("reader", subParams({ name: "run.finished", cursor: "999" }))), ERR.invalidParams);
  // 古いものが消えていれば truncated
  const old = makeHub();
  for (let i = 0; i < 3; i++) old.hub.publish("pub", "run.finished", { routine: `${i}` });
  old.clock.add(15 * 86_400_000);
  old.hub.publish("pub", "run.finished", { routine: "new" });
  await old.hub.selfCheck();
  const t = await old.hub.subscribe("reader", subParams({ name: "run.finished", cursor: "0" }));
  assert.equal(t.truncated, true);
});

test("ttl is clamped and expired subscriptions are removed", async () => {
  const { hub, clock } = makeHub();
  const r = await hub.subscribe("reader", subParams({ ttlMs: 10 }));
  assert.equal(Date.parse(r.refreshBefore!), clock.t + 60_000);
  const r2 = await hub.subscribe("reader", subParams({ ttlMs: 10 ** 12 }));
  assert.equal(Date.parse(r2.refreshBefore!), clock.t + 86_400_000);
  clock.add(86_400_001);
  await hub.runDue();
  assert.equal(hub.status("reader", false).subscriptions.length, 0);
});

test("secret rotation signs with both secrets for a while", async () => {
  const { hub, clock, recv } = makeHub();
  await hub.subscribe("reader", subParams());
  await hub.subscribe("reader", subParams({ delivery: { mode: "webhook", url: "https://hooks.example.com/in", secret: SECRET2 } }));
  hub.publish("pub", "doc.updated", { doc: "a", rev: 1 });
  await hub.runDue();
  const call = recv.events()[0]!;
  assert.equal(call.headers["webhook-signature"]!.split(" ").length, 2);
  const nowSec = Math.floor(clock.t / 1000);
  assert.ok(await verifySignature(SECRET, new Headers(call.headers), call.body, nowSec));
  assert.ok(await verifySignature(SECRET2, new Headers(call.headers), call.body, nowSec));
  clock.add(61 * 60_000);
  hub.publish("pub", "doc.updated", { doc: "b", rev: 1 });
  await hub.runDue();
  assert.equal(recv.events()[1]!.headers["webhook-signature"]!.split(" ").length, 1);
});

test("unsubscribe removes only the caller's subscription", async () => {
  const { hub } = makeHub();
  await hub.subscribe("reader", subParams());
  await hub.unsubscribe("pub", subParams());
  assert.equal(hub.status("reader", false).subscriptions.length, 1);
  await hub.unsubscribe("reader", subParams());
  assert.equal(hub.status("reader", false).subscriptions.length, 0);
});

test("status hides secrets and full urls; admin sees everyone", async () => {
  const { hub } = makeHub();
  await hub.subscribe("reader", subParams());
  const s = JSON.stringify(hub.status("pub", true));
  assert.ok(!s.includes("whsec_"));
  assert.ok(!s.includes("/in"));
  assert.ok(s.includes("hooks.example.com"));
  assert.equal(hub.status("pub", false).subscriptions.length, 0);
  assert.equal(hub.status("pub", true).subscriptions.length, 1);
});

test("taking an event out of canRead drops the subscription and refuses its refresh", async () => {
  const sql = memorySql(), c = clock(), r = fakeReceiver();
  const before = new Hub(sql, testConfig(), { transport: r.transport, now: c.now });
  await before.subscribe("reader", subParams({ name: "hub.canary" }));
  const base = testConfig();
  const after = new Hub(sql, testConfig({
    principals: base.principals.map((p) => p.name === "reader" ? { ...p, canRead: p.canRead.filter((n) => n !== "hub.canary") } : p),
  }), { transport: r.transport, now: c.now });
  after.publish("pub", "hub.canary", { sentAt: "2026-12-16T00:00:00Z", nonce: "abc" }, "reader");
  await after.runDue();
  assert.equal(r.events().length, 0);
  assert.equal(after.status("pub", true).subscriptions.length, 0);
  assert.equal(await rpcCode(after.subscribe("reader", subParams({ name: "hub.canary" }))), ERR.notFound);
});

const taskConfig = () => {
  const base = testConfig();
  return testConfig({
    approval: { path: "/approve/", audienceEnv: "AUD_A", baseUrl: "https://hub.example.com/approve/", ttlMs: 3_600_000, maxPending: 2 },
    eventTypes: [...base.eventTypes, {
      name: "task.requested", description: "t", inputSchema: { type: "object", additionalProperties: false, properties: {} },
      payloadSchema: { type: "object", additionalProperties: false, required: ["requestId", "requestedAt", "body"], properties: {
        requestId: { type: "string", pattern: "^req_[a-f0-9]{24}$", maxLength: 28 }, requestedAt: { type: "string", format: "date-time" },
        body: { type: "string", minLength: 1, maxLength: 100 } } },
      to: "required", approval: true,
    }],
    principals: base.principals.map((p) => p.name === "pub" ? { ...p, canPublish: [...p.canPublish, { name: "task.requested", to: ["reader"] }] }
      : { ...p, canRead: [...p.canRead, "task.requested"] }),
  });
};

test("an approval event waits for the owner, and only an approved one is delivered", async () => {
  const c = clock(), r = fakeReceiver();
  const hub = new Hub(memorySql(), taskConfig(), { transport: r.transport, now: c.now });
  await hub.subscribe("reader", subParams({ name: "task.requested" }));
  const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as RpcError).code; } return 0; };
  assert.equal(code(() => hub.publish("pub", "task.requested", { body: "x", requestId: "req_" + "a".repeat(24) }, "reader")), ERR.invalidParams);
  assert.equal(code(() => hub.publish("pub", "task.requested", { body: "" }, "reader")), ERR.invalidParams);
  assert.equal(code(() => hub.publish("pub", "task.requested", { body: "x" })), ERR.invalidParams); // 宛先が要る
  const held = hub.publish("pub", "task.requested", { body: "片付けて" }, "reader") as { held: boolean; requestId: string; approveUrl: string };
  assert.equal(held.held, true);
  assert.equal(held.approveUrl, "https://hub.example.com/approve/" + held.requestId);
  await hub.runDue();
  assert.equal(r.events().length, 0);
  assert.equal(hub.status("pub", true).waitingApproval.length, 1);
  const ok = hub.decide(held.requestId, "approve") as { approved: boolean; eventId: string };
  assert.ok(ok.approved);
  await hub.runDue();
  const ev = r.events();
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0]!.json.data, { body: "片付けて", requestId: held.requestId, requestedAt: "2026-12-16T00:00:00.000Z" });
  assert.equal(hub.decide(held.requestId, "approve"), null); // 二度は届けない

  const second = hub.publish("pub", "task.requested", { body: "やめる" }, "reader") as { requestId: string };
  assert.deepEqual(hub.decide(second.requestId, "reject"), { rejected: true, requestId: second.requestId });
  await hub.runDue();
  assert.equal(r.events().length, 1);

  hub.publish("pub", "task.requested", { body: "1" }, "reader");
  hub.publish("pub", "task.requested", { body: "2" }, "reader");
  assert.equal(code(() => hub.publish("pub", "task.requested", { body: "3" }, "reader")), ERR.forbidden); // 待ちの上限
  c.add(3_600_001);
  assert.equal(hub.heldList().length, 0); // 期限切れは消える
});

test("a hub with approval types needs the approval config", () => {
  const cfg = taskConfig();
  delete (cfg as { approval?: unknown }).approval;
  assert.throws(() => new Hub(memorySql(), cfg, { transport: fakeReceiver().transport }));
});

const requestConfig = () => {
  const base = testConfig();
  return testConfig({
    eventTypes: [...base.eventTypes, {
      name: "task.requested", description: "t", inputSchema: { type: "object", additionalProperties: false, properties: {} },
      payloadSchema: { type: "object", additionalProperties: false, required: ["requestId", "requestedAt", "body"], properties: {
        requestId: { type: "string", pattern: "^req_[a-f0-9]{24}$", maxLength: 28 }, requestedAt: { type: "string", format: "date-time" },
        body: { type: "string", minLength: 1, maxLength: 100 } } },
      to: "required", request: true,
    }],
    principals: base.principals.map((p) => p.name === "pub" ? { ...p, canPublish: [...p.canPublish, { name: "task.requested", to: ["reader"] }] }
      : { ...p, canRead: [...p.canRead, "task.requested"] }),
  });
};

test("a request event is stamped by the hub and delivered at once", async () => {
  const c = clock(), r = fakeReceiver();
  const hub = new Hub(memorySql(), requestConfig(), { transport: r.transport, now: c.now });
  await hub.subscribe("reader", subParams({ name: "task.requested" }));
  const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as RpcError).code; } return 0; };
  assert.equal(code(() => hub.publish("pub", "task.requested", { body: "x", requestedAt: "2026-12-16T00:00:00Z" }, "reader")), ERR.invalidParams);
  assert.equal(code(() => hub.publish("pub", "task.requested", { body: "" }, "reader")), ERR.invalidParams);
  const sent = hub.publish("pub", "task.requested", { body: "片付けて" }, "reader") as { requestId: string; eventId: string };
  assert.match(sent.requestId, /^req_[a-f0-9]{24}$/);
  assert.ok(sent.eventId);
  await hub.runDue();
  const ev = r.events();
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0]!.json.data, { body: "片付けて", requestId: sent.requestId, requestedAt: "2026-12-16T00:00:00.000Z" });
});

test("events_recent reads only what the reader may see, newest first page or after a cursor", () => {
  const c = clock();
  const hub = new Hub(memorySql(), requestConfig(), { transport: fakeReceiver().transport, now: c.now });
  const sent = hub.publish("pub", "task.requested", { body: "1" }, "reader") as { cursor: string };
  for (let i = 2; i <= 4; i++) { c.add(1000); hub.publish("pub", "task.requested", { body: String(i) }, "reader"); }
  const latest = hub.recent("reader", { name: "task.requested", limit: 2 });
  assert.deepEqual(latest.events.map((e) => (e.data as { body: string }).body), ["3", "4"]);
  const next = hub.recent("reader", { name: "task.requested", after: sent.cursor, limit: 2 });
  assert.deepEqual(next.events.map((e) => (e.data as { body: string }).body), ["2", "3"]);
  assert.equal(next.more, true);
  assert.equal(hub.recent("reader", { after: next.cursor }).events.length, 1);
  // 読めない種類・先の cursor・範囲の外の limit は断る。
  assert.throws(() => hub.recent("reader", { name: "nope" }));
  assert.throws(() => hub.recent("reader", { after: "999" }));
  assert.throws(() => hub.recent("reader", { limit: 0 }));
});
