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
  const endpoints = config.principals.filter((p) => !p.socket);
  const paths = endpoints.map((p) => p.path), auds = endpoints.map((p) => p.audienceEnv);
  assert.equal(new Set(config.principals.map((p) => p.name)).size, config.principals.length);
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

test("the portal sends a task to GLM over the socket; GLM answers on it", () => {
  const hub = new Hub(memorySql(), config, { transport: fakeReceiver().transport, now: () => Date.parse("2026-12-16T14:00:00Z") });
  const glm = config.principals.find((p) => p.name === "glm")!;
  assert.equal(glm.path, undefined); // 入口は無い
  assert.deepEqual(glm.socket, { binding: "OCI_TUNNEL", address: "127.0.0.1:8830" });
  // dots は GLM 宛ての依頼を読めない。
  assert.ok(!config.principals.find((p) => p.name === "dots")!.canRead.some((n) => n.startsWith("glm.")));
  const sent = hub.publish("portal", "glm.task.requested", { title: "試し", body: "gw31415/dotfiles について回答" }, "glm") as { requestId: string };
  assert.throws(() => hub.publish("portal", "glm.task.requested", { title: "x", body: "y" })); // to が要る
  assert.deepEqual(hub.socketWanted(), ["glm"]);
  const done = { requestId: sent.requestId, result: "failed", reason: "limit", resetAt: "2026-12-16T19:00:00Z",
    summary: "Z.AI の上限", commits: 0, finishedAt: "2026-12-16T14:00:05Z" };
  assert.equal(hub.socketResult("glm", "glm.task.finished", done), sent.requestId);
  hub.socketResult("glm", "glm.task.finished", done); // 送り直しは出し直さない
  const got = hub.recent("portal", { name: "glm.task.finished" });
  assert.equal(got.events.length, 1);
  assert.equal((got.events[0]!.data as { requestId: string }).requestId, sent.requestId);
  assert.deepEqual(hub.socketWanted(), []);
  assert.throws(() => hub.socketResult("glm", "dots.task.finished", { ...done, requestId: sent.requestId }));
});

test("GPT questions reach only the dedicated socket and return once", () => {
  const hub = new Hub(memorySql(), config, { transport: fakeReceiver().transport });
  const data = { title: "試し", body: "返事だけ" };
  assert.throws(() => hub.publish("portal", "gpt.task.requested", data, "glm"));
  assert.throws(() => hub.publish("portal", "gpt.task.requested", { ...data, repo: "a/b" }, "gpt"));
  assert.ok(!config.principals.find(p => p.name === "dots")!.canRead.some(n => n.startsWith("gpt.")));
  const { requestId } = hub.publish("portal", "gpt.task.requested", { ...data, body: "github.com/a/b を修正" }, "gpt") as { requestId: string };
  assert.deepEqual(hub.socketWanted(), ["gpt"]);
  const done = { requestId, result: "done", summary: "回答", repo: "a/b", branch: "gpt/abcd1234", commits: 1, diffstat: "1 file changed", finishedAt: new Date().toISOString() };
  assert.throws(() => hub.socketResult("glm", "gpt.task.finished", done));
  assert.equal(hub.socketResult("gpt", "gpt.task.finished", done), requestId);
  hub.socketResult("gpt", "gpt.task.finished", done);
  assert.equal(hub.recent("portal", { name: "gpt.task.finished" }).events.length, 1);
  assert.deepEqual(hub.socketWanted(), []);
});

test("未担当の合図に作業内容を含めず、同じキーの再送では起こさない",()=>{
 let now=Date.now()
 const hub=new Hub(memorySql(),config,{transport:fakeReceiver().transport,now:()=>now})
 const task={title:"private",body:"private",key:"sample"}
 hub.board.submit("portal",task)
 hub.board.submit("portal",task)
 const notices=()=>hub.recent("dots",{name:"tasks.available"}).events.map(e=>e.data)
 assert.deepEqual(notices(),[{capability:"general"}])
 hub.board.claim("a",["general"])
 now+=301000
 hub.board.expire()
 assert.equal(notices().length,2)
})
