// Ama の設定 (src/config.ts) が本体の約束を満たすか。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../hub/core.ts";
import { config } from "../src/config.ts";
import { fakeReceiver, memorySql } from "./helpers.ts";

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
  // dots への依頼は Ama の承認が要る。
  assert.equal(config.eventTypes.find((t) => t.name === "dots.task.requested")?.approval, true);
  // 12/16 の計測が終わったので、dots は試しの合図を購読できない。
  assert.ok(!dots.canRead.includes("hub.canary"));
  assert.ok(dots.limits);
});
