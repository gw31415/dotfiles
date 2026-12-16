import { test } from "node:test";
import assert from "node:assert/strict";
import { drain, makeHub, subParams } from "./helpers.ts";

test("the canary goes through signing and verification in-process", async () => {
  const { hub, clock, recv } = makeHub();
  const h1 = await hub.selfCheck();
  assert.equal(h1.ok, true);
  await hub.runDue();
  assert.equal(recv.calls.length, 0, "the canary never leaves the hub");
  const st = hub.status("pub", true);
  assert.ok(st.canary.seen && st.canary.sent);
  clock.add(20 * 60_000);
  assert.equal((await hub.selfCheck()).ok, true);
});

test("an undelivered canary opens an alert, which closes once it is delivered", async () => {
  const { hub, clock, recv } = makeHub();
  await hub.subscribe("reader", subParams({ name: "hub.alert.opened" }));
  await hub.subscribe("reader", subParams({ name: "hub.alert.closed", delivery: { mode: "webhook", url: "https://hooks.example.com/in", secret: subParams().delivery.secret } }));
  await hub.selfCheck(); // canary を出すが、runDue しない
  clock.add(16 * 60_000);
  const h = await hub.selfCheck();
  assert.ok(h.problems.some((p) => p.key === "canary.not_delivered"));
  await drain(hub, clock);
  assert.ok(recv.events().some((c) => c.json.name === "hub.alert.opened" && (c.json.data as { alert: string }).alert === "canary.not_delivered"));
  // runDue が届けたので直る
  const h2 = await hub.selfCheck();
  assert.ok(!h2.problems.some((p) => p.key === "canary.not_delivered"));
  await drain(hub, clock);
  assert.ok(recv.events().some((c) => c.json.name === "hub.alert.closed"));
});

test("a failing delivery for over 30 minutes and an old backlog are reported", async () => {
  const { hub, clock, recv } = makeHub();
  await hub.subscribe("reader", subParams({ name: "run.finished" }));
  recv.state.status = 500;
  hub.publish("pub", "run.finished", { routine: "x" });
  await drain(hub, clock, 31 * 60_000);
  clock.add(31 * 60_000);
  const h = await hub.selfCheck();
  assert.ok(h.problems.some((p) => p.key === "delivery.failing:reader:run.finished"));
  clock.add(60 * 60_000);
  const h2 = await hub.selfCheck();
  assert.ok(h2.problems.some((p) => p.key === "backlog:reader:run.finished"));
});

test("deadlines: missing signal opens, the signal closes it, and activeFrom is honored", async () => {
  const { hub, clock } = makeHub({
    deadlines: [{ id: "daily", name: "run.finished", source: "pub", match: { routine: "check" }, windowStart: "03:00", dueAt: "04:30", activeFrom: "2026-12-17" }],
  });
  // 12/16 09:00 JST: 12/16 の期限は見張りの前
  assert.equal((await hub.selfCheck()).ok, true);
  // 12/17 04:31 JST = 12/16 19:31Z
  clock.t = Date.parse("2026-12-16T19:31:00Z");
  let h = await hub.selfCheck();
  assert.ok(h.problems.some((p) => p.key === "deadline:daily"));
  hub.publish("pub", "run.finished", { routine: "other" });
  h = await hub.selfCheck();
  assert.ok(h.problems.some((p) => p.key === "deadline:daily"));
  hub.publish("pub", "run.finished", { routine: "check" });
  h = await hub.selfCheck();
  assert.ok(!h.problems.some((p) => p.key === "deadline:daily"));
  // 12/18 03:10 JST: まだ期限前なので、前の日 (届いた) を見る
  clock.t = Date.parse("2026-12-17T18:10:00Z");
  assert.ok(!(await hub.selfCheck()).problems.some((p) => p.key === "deadline:daily"));
  // 12/18 03:20 JST に届けば、04:30 を過ぎても問題なし
  clock.t = Date.parse("2026-12-17T18:20:00Z");
  hub.publish("pub", "run.finished", { routine: "check" });
  clock.t = Date.parse("2026-12-17T19:40:00Z");
  assert.ok(!(await hub.selfCheck()).problems.some((p) => p.key === "deadline:daily"));
});

test("expected subscriptions alert only after they have existed", async () => {
  const { hub, clock } = makeHub({ expectedSubscriptions: [{ principal: "reader", name: "doc.updated" }] });
  assert.equal((await hub.selfCheck()).ok, true);
  await hub.subscribe("reader", subParams());
  assert.equal((await hub.selfCheck()).ok, true);
  clock.add(86_400_001);
  await hub.runDue();
  const h = await hub.selfCheck();
  assert.ok(h.problems.some((p) => p.key === "subscription.missing:reader:doc.updated"));
});
