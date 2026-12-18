// 依頼の状態・結果・取り消し (requests_status・requests_result・requests_cancel) を試す。
import { test } from "node:test";
import assert from "node:assert/strict";
import { ERR, Hub, RpcError } from "../hub/core.ts";
import { handleMessage } from "../hub/mcp.ts";
import { clock, drain, fakeReceiver, memorySql, subParams, testConfig } from "./helpers.ts";
import type { HubConfig } from "../hub/types.ts";

const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", additionalProperties: false, required, properties: props });
const rid = { type: "string", pattern: "^req_[a-f0-9]{24}$", maxLength: 28 };
const at = { type: "string", format: "date-time" };

function config(): HubConfig {
  const base = testConfig();
  return testConfig({
    eventTypes: [...base.eventTypes,
      { name: "task.requested", description: "t", inputSchema: obj({}), to: "required", request: true, reply: "task.finished", cancel: "task.cancelled",
        payloadSchema: obj({ requestId: rid, requestedAt: at, body: { type: "string", minLength: 1, maxLength: 100 } }, ["requestId", "requestedAt", "body"]) },
      { name: "task.finished", description: "f", inputSchema: obj({ requestId: rid }), to: "forbidden", filterKeys: ["requestId"],
        payloadSchema: obj({ requestId: rid, result: { type: "string", enum: ["done", "failed"] }, commit: { type: "string", maxLength: 40 } }, ["requestId", "result"]) },
      { name: "task.cancelled", description: "c", inputSchema: obj({ requestId: rid }), to: "required", filterKeys: ["requestId"],
        payloadSchema: obj({ requestId: rid, cancelledAt: at }, ["requestId", "cancelledAt"]) },
      { name: "job.requested", description: "j", inputSchema: obj({}), to: "required", request: true, reply: "job.finished",
        payloadSchema: obj({ requestId: rid, requestedAt: at, body: { type: "string", maxLength: 40 } }, ["requestId", "requestedAt", "body"]) },
      { name: "job.finished", description: "j", inputSchema: obj({}), to: "forbidden", payloadSchema: obj({ requestId: rid, ok: { type: "boolean" } }, ["requestId", "ok"]) },
    ],
    principals: [
      ...base.principals.map((p) => p.name === "pub"
        ? { ...p, canPublish: [...p.canPublish, { name: "task.requested", to: ["reader"] }, { name: "job.requested", to: ["worker"] }] }
        : { ...p, canRead: [...p.canRead, "task.requested", "task.cancelled"], canPublish: [...p.canPublish, { name: "task.finished" }] }),
      { name: "worker", profile: "spec" as const, canRead: ["job.requested"], canPublish: [{ name: "job.finished" }], socket: { binding: "NET", address: "127.0.0.1:1" } },
    ],
  });
}

function setup() {
  const c = clock(), r = fakeReceiver();
  const hub = new Hub(memorySql(), config(), { transport: r.transport, now: c.now });
  return { hub, c, r };
}
const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as RpcError).code; } return 0; };
const call = (hub: Hub, p: string, name: string, args: Record<string, unknown>) =>
  handleMessage(hub, p, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, new Headers()) as Promise<Record<string, any>>;

test("a request goes waiting → working → done, and the result is read by its requestId", async () => {
  const { hub, c, r } = setup();
  const { requestId } = hub.publish("pub", "task.requested", { body: "直して" }, "reader") as { requestId: string };
  let s = hub.requestStatus("pub", requestId);
  assert.equal(s.state, "waiting");
  assert.equal(s.listening, false); // 受け手が購読していない
  await hub.subscribe("reader", subParams({ name: "task.requested", cursor: "0" }));
  c.add(1000);
  await drain(hub, c);
  assert.equal(r.events().length, 1);
  s = hub.requestStatus("pub", requestId);
  assert.equal(s.state, "working");
  assert.equal(s.listening, true);
  assert.equal(s.deliveredAt, new Date(c.t).toISOString());
  assert.equal(hub.requestResult("pub", requestId).result, null);
  c.add(60_000);
  hub.publish("reader", "task.finished", { requestId, result: "done", commit: "abc1234" });
  s = hub.requestStatus("pub", requestId);
  assert.equal(s.state, "done");
  assert.equal(s.lastNoticeAt, new Date(c.t).toISOString());
  assert.deepEqual(hub.requestResult("pub", requestId).result, { requestId, result: "done", commit: "abc1234" });
  // 終わった依頼の取り消しは何もしない。
  assert.equal(hub.cancelRequest("pub", requestId).cancelled, false);
});

test("unknown ids and other senders' requests are not found; bad ids are refused", () => {
  const { hub } = setup();
  const { requestId } = hub.publish("pub", "task.requested", { body: "x" }, "reader") as { requestId: string };
  assert.equal(code(() => hub.requestStatus("pub", "req_" + "0".repeat(24))), ERR.notFound);
  assert.equal(code(() => hub.requestStatus("reader", requestId)), ERR.notFound); // reader は出し手でも管理の入口でもない
  assert.equal(code(() => hub.requestStatus("pub", "nope")), ERR.invalidParams);
});

test("cancelling before delivery stops the hub from delivering it", async () => {
  const { hub, c, r } = setup();
  await hub.subscribe("reader", subParams({ name: "task.requested" }));
  const { requestId } = hub.publish("pub", "task.requested", { body: "やっぱりやめる" }, "reader") as { requestId: string };
  const res = hub.cancelRequest("pub", requestId);
  assert.equal(res.cancelled, true);
  await drain(hub, c);
  assert.equal(r.events().length, 0);
  assert.equal(hub.requestStatus("pub", requestId).state, "cancelled");
  assert.equal(hub.cancelRequest("pub", requestId).cancelled, false);
});

test("cancelling after delivery sends the cancel event to the recipient only", async () => {
  const { hub, c, r } = setup();
  await hub.subscribe("reader", subParams({ name: "task.requested" }));
  await hub.subscribe("reader", subParams({ name: "task.cancelled", arguments: {} }));
  const { requestId } = hub.publish("pub", "task.requested", { body: "x" }, "reader") as { requestId: string };
  await drain(hub, c);
  assert.equal(hub.requestStatus("pub", requestId).state, "working");
  c.add(10_000);
  assert.equal(hub.cancelRequest("pub", requestId).cancelled, true);
  await drain(hub, c);
  const ev = r.events().map((e) => e.json);
  assert.deepEqual(ev.map((e) => e.name), ["task.requested", "task.cancelled"]);
  assert.equal((ev[1]!.data as { requestId: string }).requestId, requestId);
  const s = hub.requestStatus("pub", requestId);
  assert.equal(s.state, "cancelled");
  // 取り消しの後に来た返事も読める。
  hub.publish("reader", "task.finished", { requestId, result: "failed" });
  assert.equal(hub.requestStatus("pub", requestId).state, "cancelled");
  assert.equal((hub.requestResult("pub", requestId).result as { result: string }).result, "failed");
});

test("a socket recipient's request can be withdrawn while waiting, but not once it was accepted", () => {
  const { hub } = setup();
  const a = hub.publish("pub", "job.requested", { body: "a" }, "worker") as { requestId: string };
  const b = hub.publish("pub", "job.requested", { body: "b" }, "worker") as { requestId: string };
  assert.equal(hub.requestStatus("pub", a.requestId).listening, true);
  assert.equal(hub.cancelRequest("pub", a.requestId).cancelled, true);
  assert.deepEqual(hub.openJobs("worker").map((j) => (j.data as { requestId: string }).requestId), [b.requestId]);
  hub.jobAccepted("worker", b.requestId);
  assert.equal(hub.requestStatus("pub", b.requestId).state, "working");
  assert.equal(code(() => hub.cancelRequest("pub", b.requestId)), ERR.unsupported);
  hub.socketResult("worker", "job.finished", { requestId: b.requestId, ok: true });
  assert.equal(hub.requestStatus("pub", b.requestId).state, "done");
});

test("tools: requests_* only where requests can be sent; waitSeconds returns as soon as the state changes", async () => {
  const { hub } = setup();
  const list = await handleMessage(hub, "pub", { jsonrpc: "2.0", id: 1, method: "tools/list" }, new Headers()) as Record<string, any>;
  assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name),
    ["events_publish", "events_recent", "requests_status", "requests_result", "requests_cancel", "events_status","tasks_grade","tasks_submit","tasks_status","tasks_cancel","tasks_claim","tasks_renew","tasks_finish"]);
  const rl = await handleMessage(hub, "reader", { jsonrpc: "2.0", id: 1, method: "tools/list" }, new Headers()) as Record<string, any>;
  assert.ok(!rl.result.tools.some((t: { name: string }) => t.name.startsWith("requests_")));

  const { requestId } = hub.publish("pub", "task.requested", { body: "x" }, "reader") as { requestId: string };
  const quick = await call(hub, "pub", "requests_status", { requestId });
  assert.equal(quick.result.structuredContent.state, "waiting");
  const started = Date.now();
  const waiting = call(hub, "pub", "requests_status", { requestId, waitSeconds: 5 });
  setTimeout(() => hub.publish("reader", "task.finished", { requestId, result: "done" }), 50);
  const w = await waiting;
  assert.equal(w.result.structuredContent.state, "done");
  assert.ok(Date.now() - started < 2000);
  const res = await call(hub, "pub", "requests_result", { requestId });
  assert.equal(res.result.structuredContent.result.result, "done");
  const bad = await call(hub, "pub", "requests_status", { requestId, waitSeconds: 99 });
  assert.equal(bad.result.isError, true);
  const extra = await call(hub, "pub", "requests_cancel", { requestId, why: "x" });
  assert.equal(extra.result.isError, true);
  const missing = await call(hub, "pub", "requests_result", { requestId: "req_" + "1".repeat(24) });
  assert.equal(missing.result.isError, true);
  // 待ち時間が切れたら、そのときの状態を返す。
  const other = hub.publish("pub", "task.requested", { body: "y" }, "reader") as { requestId: string };
  const t0 = Date.now();
  const timed = await call(hub, "pub", "requests_status", { requestId: other.requestId, waitSeconds: 1 });
  assert.equal(timed.result.structuredContent.state, "waiting");
  assert.ok(Date.now() - t0 >= 900);
});

test("MCP の受け手が名前指定なしの案件を取得し、別の受け手に引き継ぐ",async()=>{
 const {hub}=setup()
 const tool=async(p,n,a)=>(await call(hub,p,"tasks_"+n,a)).result.structuredContent
 const t=await tool("pub","submit",{key:"fixture",title:"fixture",body:"body"})
 const {task}=await tool("reader","claim",{})
 assert.equal(task.taskId,t.taskId)
 assert.equal((await tool("pub","claim",{})).task,null)
 assert.ok((await tool("reader","renew",{requestId:task.requestId})).renewed)
 assert.ok((await tool("reader","finish",{requestId:task.requestId,result:"done",summary:"ok"})).accepted)
 assert.equal((await tool("pub","status",{taskId:t.taskId})).data.summary,"ok")
})
test("delivery and empty or accepted claims have separate cursors and private traces",async()=>{
 const cfg=config()
 cfg.eventTypes.push({name:"tasks.available",description:"fixture",inputSchema:obj({}),payloadSchema:obj({capability:{type:"string",maxLength:80}})})
 cfg.principals.find(x=>x.name==="reader")!.canRead.push("tasks.available")
 const c=clock(), hub=new Hub(memorySql(),cfg,{transport:fakeReceiver().transport,now:c.now})
 await hub.subscribe("reader",subParams({name:"tasks.available"}))
 const tool=async(n,a)=>(await call(hub,"reader","tasks_"+n,a)).result.structuredContent
 hub.board.submit("pub",{key:"a",title:"private",body:"private"})
 await drain(hub,c)
 const cursor=hub.status("reader",false).taskDeliveries[0]!.cursor
 const runId="12345678-1234-1234-1234-123456789abc"
 const {task,claimId}=await tool("claim",{triggerCursor:cursor,runId})
 assert(task.requestId)
 assert((await tool("finish",{requestId:task.requestId,result:"done",summary:"secret"})).accepted)
 const trace=hub.status("reader",false).taskTrace
 assert.equal(trace.length,2)
 for(const row of trace){
  assert.equal(row.claimId,claimId)
  assert.equal(row.triggerDelivered,true)
  assert.equal(row.taskCursor,cursor)
  assert.equal(row.runId,runId)
 }
 assert(!JSON.stringify(trace).includes("secret"))
 await tool("claim",{triggerCursor:"99999999"})
 assert.equal(hub.status("reader",false).taskTrace[0]!.triggerDelivered,false)
 assert.deepEqual(hub.status("pub",false).taskTrace,[])
})
test("a later delivery cannot confirm an earlier claim",()=>{
 const sql=memorySql(),c=clock(),h=new Hub(sql,config(),{transport:fakeReceiver().transport,now:c.now})
 h.board.submit("pub",{key:"test",title:"title",body:"body"})
 const {task}=h.board.claimWithTrace("reader",["general"],undefined,"1",undefined)
 c.add(1)
 sql.exec("INSERT INTO task_delivery VALUES(?,?,?)","reader",1,c.now())
 c.add(1)
 h.board.finish("reader",{requestId:task!.requestId,result:"done",summary:"ok"})
 assert.deepEqual(h.status("reader",false).taskTrace.map(r=>r.triggerDelivered),[false,false])
})
