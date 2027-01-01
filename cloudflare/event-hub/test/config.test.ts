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
  // 依頼はポータルから共通の受付に出す。dots は取るだけ。宛先つきの依頼の種類は無い。
  assert.deepEqual(config.principals.map((p) => [p.name, p.tasks]), [["portal", "submit"], ["dots", "work"], ["glm", undefined], ["gpt", undefined], ["openai", undefined]]);
  assert.ok(!config.eventTypes.some((t) => t.name.includes(".task.")));
  // 12/16 の計測が終わったので、dots は試しの合図を購読できない。
  assert.ok(!dots.canRead.includes("hub.canary"));
  assert.ok(dots.limits);
});

test("GLM and GPT take work over their own sockets, by capability", () => {
  const hub = new Hub(memorySql(), config, { transport: fakeReceiver().transport });
  for (const [name, address] of [["glm", "127.0.0.1:8830"], ["gpt", "127.0.0.1:8831"]]) {
    const p = config.principals.find((x) => x.name === name)!;
    assert.equal(p.path, undefined); // 入口は無い
    assert.deepEqual(p.socket, { binding: "OCI_TUNNEL", address });
  }
  const { taskId } = hub.board.submit("portal", { key: "q", title: "設計相談", body: "b", capability: "gpt" });
  assert.equal(hub.board.claim("glm", ["general", "glm"]), null);
  const { requestId } = hub.board.claim("gpt", ["gpt"])!;
  assert.equal(hub.socketResult("gpt", { requestId, result: "done", summary: "回答", commits: 0, finishedAt: new Date().toISOString() }), requestId);
  hub.socketResult("gpt", { requestId, result: "done", summary: "送り直し" });
  assert.equal(hub.board.status("portal", taskId).data!.summary, "回答");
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

test("GPT だけ・GLM だけが取る依頼を、同じ担当に確かめさせる形は登録で断る", () => {
  const { board } = new Hub(memorySql(), config, { transport: fakeReceiver().transport, now: () => Date.UTC(2027, 0, 1) });
  const ask = (capability: string, verifyCapability?: string) => board.submit("portal", { key: capability + verifyCapability, title: "t", body: "b", capability,
    checks: [{ id: "ok", text: "t" }], verify: "other", ...(verifyCapability ? { verifyCapability } : {}) });
  for (const c of ["gpt", "glm"]) assert.throws(() => ask(c), /自分の成果を確かめる形/);
  for (const [c, v] of [["gpt", "glm"], ["gpt", "oci-git"], ["oci-git", "oci-git"]] as const) assert.equal(ask(c, v).state, "waiting");
});
