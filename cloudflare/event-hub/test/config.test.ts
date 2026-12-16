// Ama の設定 (src/config.ts) が本体の約束を満たすか。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../hub/core.ts";
import { config } from "../src/config.ts";
import { fakeReceiver, memorySql, SECRET } from "./helpers.ts";

test("the deployed config builds a hub and its self-check passes", async () => {
  const hub = new Hub(memorySql(), config, { transport: fakeReceiver().transport, now: () => Date.parse("2026-12-16T12:00:00Z") });
  assert.equal((await hub.selfCheck()).ok, true);
  assert.ok(hub.publish("portal", "design.instructions.updated", { docId: "AbCdEfGh12345678", kind: "fix", revision: 3, changedAt: "2026-12-16T12:00:00Z" }).eventId);
  assert.ok(hub.publish("portal", "routine.run.finished", { routine: "dots-design-check", result: "changed", finishedAt: "2026-12-16T12:00:00Z" }).eventId);
});

test("paths, audiences and names are unique; dots can read what portal publishes", () => {
  const paths = config.principals.map((p) => p.path), auds = config.principals.map((p) => p.audienceEnv);
  assert.equal(new Set(paths).size, paths.length);
  assert.equal(new Set(auds).size, auds.length);
  const dots = config.principals.find((p) => p.name === "dots")!;
  for (const r of config.principals.find((p) => p.name === "portal")!.canPublish) {
    if (r.to && !r.to.includes("dots")) continue;
    assert.ok(dots.canRead.includes(r.name), r.name);
  }
  // dots への依頼はポータルから承認なしで出し、返事は dots だけが出してポータルが読む。
  assert.equal(config.eventTypes.find((t) => t.name === "dots.task.requested")!.request, true);
  assert.deepEqual(config.principals.filter((p) => p.canPublish.some((r) => r.name === "dots.task.requested")).map((p) => p.name), ["portal"]);
  assert.deepEqual(config.principals.filter((p) => p.canPublish.some((r) => r.name === "dots.task.finished")).map((p) => p.name), ["dots"]);
  assert.ok(config.principals.find((p) => p.name === "portal")!.canRead.includes("dots.task.finished"));
  // 12/16 の計測が終わったので、dots は試しの合図を購読できない。
  assert.ok(!dots.canRead.includes("hub.canary"));
  assert.ok(dots.limits);
});

test("the portal sends a task to dots, dots answers, and the portal reads the answer", async () => {
  const r = fakeReceiver();
  const hub = new Hub(memorySql(), config, { transport: r.transport, now: () => Date.parse("2026-12-16T12:00:00Z") });
  const sent = hub.publish("portal", "dots.task.requested", { title: "試し", body: "何もしないで返事だけ出す" }, "dots") as { requestId: string };
  assert.match(sent.requestId, /^req_[a-f0-9]{24}$/);
  hub.publish("dots", "dots.task.finished", { requestId: sent.requestId, result: "done", summary: "返事だけ出した", finishedAt: "2026-12-16T12:00:05Z" });
  const got = hub.recent("portal", { name: "dots.task.finished" });
  assert.equal(got.events.length, 1);
  assert.equal((got.events[0]!.data as { requestId: string }).requestId, sent.requestId);
  assert.throws(() => hub.publish("portal", "dots.task.finished", { requestId: sent.requestId, result: "done", summary: "x", finishedAt: "2026-12-16T12:00:05Z" }));
});

test("the portal sends a task to GLM; GLM subscribes only on its own host and answers", async () => {
  const r = fakeReceiver();
  const hub = new Hub(memorySql(), config, { transport: r.transport, now: () => Date.parse("2026-12-16T14:00:00Z") });
  const glm = config.principals.find((p) => p.name === "glm")!;
  assert.ok(glm.serviceTokenEnv);
  assert.deepEqual(glm.canRead, ["glm.task.requested"]);
  // dots は GLM 宛ての依頼を読めない。
  assert.ok(!config.principals.find((p) => p.name === "dots")!.canRead.some((n) => n.startsWith("glm.")));
  const sub = (url: string) => hub.subscribe("glm", { name: "glm.task.requested", delivery: { mode: "webhook", url, secret: SECRET } });
  await assert.rejects(sub("https://chatgpt.com/hook"));
  const s = await sub("https://glm-hook.amas.dev/hook") as { cursor: string };
  const sent = hub.publish("portal", "glm.task.requested", { title: "試し", body: "返事だけ", repo: "gw31415/dotfiles" }, "glm") as { requestId: string; cursor: string };
  assert.ok(Number(sent.cursor) > Number(s.cursor));
  assert.throws(() => hub.publish("portal", "glm.task.requested", { title: "x", body: "y" })); // to が要る
  hub.publish("glm", "glm.task.finished", { requestId: sent.requestId, result: "failed", reason: "limit", resetAt: "2026-12-16T19:00:00Z",
    summary: "Z.AI の上限", commits: 0, finishedAt: "2026-12-16T14:00:05Z" });
  const got = hub.recent("portal", { name: "glm.task.finished" });
  assert.equal((got.events[0]!.data as { requestId: string }).requestId, sent.requestId);
  assert.throws(() => hub.publish("glm", "dots.task.finished", { requestId: sent.requestId, result: "done", summary: "x", finishedAt: "2026-12-16T12:00:05Z" }));
});
