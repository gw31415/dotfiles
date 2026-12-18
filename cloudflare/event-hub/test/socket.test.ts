// socket の受け手へのつながり (hub/socket.ts) を、偽物の TCP (TransformStream の組) で試す。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../hub/core.ts";
import { SocketLink, type SocketLike } from "../hub/socket.ts";
import { clock, fakeReceiver, memorySql, testConfig } from "./helpers.ts";

const obj = (props: Record<string, unknown>, required: string[] = []) => ({ type: "object", additionalProperties: false, required, properties: props });
const rid = { type: "string", pattern: "^req_[a-f0-9]{24}$", maxLength: 40 };

function socketHub() {
  const base = testConfig();
  const c = clock();
  const config = {
    ...base,
    eventTypes: [...base.eventTypes,
      { name: "job.requested", description: "d", inputSchema: obj({}), request: true, to: "required" as const,
        payloadSchema: obj({ requestId: rid, requestedAt: { type: "string", format: "date-time" }, body: { type: "string", maxLength: 40 } }, ["requestId", "requestedAt", "body"]) },
      { name: "job.finished", description: "d", inputSchema: obj({}), to: "forbidden" as const,
        payloadSchema: obj({ requestId: rid, ok: { type: "boolean" } }, ["requestId", "ok"]) }],
    principals: [...base.principals.map((p) => p.admin ? { ...p, canPublish: [...p.canPublish, { name: "job.requested", to: ["worker"] }], canRead: [...p.canRead, "job.finished"] } : p),
      { name: "worker", profile: "spec" as const, canRead: ["job.requested"], canPublish: [{ name: "job.finished" }], socket: { binding: "NET", address: "127.0.0.1:1" } }],
  };
  return { hub: new Hub(memorySql(), config, { transport: fakeReceiver().transport, now: c.now }), c };
}

/** ハブ側と受け手側の組。受け手側は行で読み書きする。 */
function pipe() {
  const toPeer = new TransformStream<Uint8Array, Uint8Array>(), toHub = new TransformStream<Uint8Array, Uint8Array>();
  const sock: SocketLike = { readable: toHub.readable, writable: toPeer.writable, close: async () => { try { await toHub.writable.close(); } catch { /* */ } } };
  const reader = toPeer.readable.getReader(), writer = toHub.writable.getWriter();
  let buf = "";
  const peer = {
    async line(): Promise<Record<string, unknown>> {
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl >= 0) { const l = buf.slice(0, nl); buf = buf.slice(nl + 1); return JSON.parse(l) as Record<string, unknown>; }
        const r = await reader.read();
        if (r.done) throw new Error("closed");
        buf += new TextDecoder().decode(r.value);
      }
    },
    send: (m: unknown) => writer.write(new TextEncoder().encode(JSON.stringify(m) + "\n")),
    close: () => writer.close(),
  };
  return { sock, peer };
}

const admin = () => testConfig().principals.find((p) => p.admin)!.name;

test("a task goes out on connect, the result comes back at once and is acked, then the link closes", async () => {
  const { hub } = socketHub();
  const { requestId } = hub.publish(admin(), "job.requested", { body: "x" }, "worker") as { requestId: string };
  const { sock, peer } = pipe();
  const link = new SocketLink(hub, "worker", () => sock);
  const run = link.kick()!;
  const task = await peer.line();
  assert.equal(task.type, "task");
  assert.equal((task.data as { requestId: string }).requestId, requestId);
  await peer.send({ type: "ping" });
  await peer.send({ type: "accepted", requestId });
  // 次の依頼は開いている接続にそのまま流れる。
  const second = hub.publish(admin(), "job.requested", { body: "y" }, "worker") as { requestId: string };
  link.kick();
  assert.equal(((await peer.line()).data as { requestId: string }).requestId, second.requestId);
  await peer.send({ type: "result", name: "job.finished", data: { requestId, ok: true } });
  assert.deepEqual(await peer.line(), { type: "ack", requestId });
  assert.equal(hub.recent(admin(), { name: "job.finished" }).events.length, 1);
  await peer.send({ type: "result", name: "job.finished", data: { requestId: second.requestId, ok: false } });
  assert.deepEqual(await peer.line(), { type: "ack", requestId: second.requestId });
  assert.equal(await run, true); // 返し終えたので閉じた
  assert.deepEqual(hub.socketWanted(), []);
  assert.equal(link.alive, false);
});

test("a dropped link reports failure; reconnecting resends open tasks and a repeated result is not published twice", async () => {
  const { hub } = socketHub();
  const { requestId } = hub.publish(admin(), "job.requested", { body: "x" }, "worker") as { requestId: string };
  const a = pipe();
  const link = new SocketLink(hub, "worker", () => a.sock);
  const run = link.kick()!;
  await a.peer.line();
  await a.peer.send({ type: "accepted", requestId });
  await a.peer.close();
  assert.equal(await run, false);
  const st = hub.status(admin(), true).sockets.find((s) => s.principal === "worker")!;
  assert.equal(st.openJobs, 1);
  assert.ok(st.downSince);

  const b = pipe();
  const link2 = new SocketLink(hub, "worker", () => b.sock);
  const run2 = link2.kick()!;
  assert.equal(((await b.peer.line()).data as { requestId: string }).requestId, requestId); // 預けた依頼も送り直す
  await b.peer.send({ type: "result", name: "job.finished", data: { requestId, ok: true } });
  await b.peer.line();
  assert.equal(await run2, true);
  // 受け手が ack を受け取り損ねて送り直しても、二度は出さない。
  hub.socketResult("worker", "job.finished", { requestId, ok: true });
  assert.equal(hub.recent(admin(), { name: "job.finished" }).events.length, 1);
  assert.equal(hub.status(admin(), true).sockets.find((s) => s.principal === "worker")!.downSince, null);
});

test("a connect error is recorded and nothing is opened when there is no task", async () => {
  const { hub } = socketHub();
  let opened = 0;
  const link = new SocketLink(hub, "worker", () => { opened++; throw new Error("no route"); });
  assert.equal(link.kick(), null);
  hub.publish(admin(), "job.requested", { body: "x" }, "worker");
  assert.equal(await link.kick(), false);
  assert.equal(opened, 1);
  const err = hub.status(admin(), true).sockets[0]!.lastError as { error: string };
  assert.match(err.error, /no route/);
});

test("self-check raises socket.down after 10 minutes without a link while a task waits", async () => {
  const { hub, c } = socketHub();
  hub.publish(admin(), "job.requested", { body: "x" }, "worker");
  hub.noteSocket("worker", false, "refused");
  c.add(11 * 60_000);
  const h = await hub.selfCheck();
  assert.ok(h.problems.some((p) => p.key === "socket.down:worker"));
});

test("指名なしでは本文を渡す前に受け手の取得を待つ",async()=>{
 const {hub}=socketHub()
 const {taskId}=hub.board.submit(admin(),{key:"one",title:"title",body:"body"})
 assert.deepEqual(hub.socketWanted(),["worker"])
 const {sock,peer}=pipe()
 const run=new SocketLink(hub,"worker",()=>sock).kick()
 assert.deepEqual(await peer.line(),{type:"offer"})
 assert.equal(hub.board.status(admin(),taskId).state,"waiting")
 await peer.send({type:"pull",model:"test/v1",capabilities:["general"]})
 const requestId=(await peer.line()).data.requestId
 await peer.send({type:"result",name:"job.finished",data:{requestId,result:"done",summary:"ok"}})
 assert.deepEqual(await peer.line(),{type:"ack",requestId})
 assert.equal(await run,true)
 assert.equal(hub.board.status(admin(),taskId).data.summary,"ok")
 assert.equal(hub.status("worker",false).harnessEvaluation.rows[0]!.model,"test/v1")
 assert.deepEqual(hub.socketWanted(),[])
})
