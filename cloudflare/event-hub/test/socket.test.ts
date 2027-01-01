// socket の受け手へのつながり (hub/socket.ts) を、偽物の TCP (TransformStream の組) で試す。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../hub/core.ts";
import { SocketLink, type SocketLike } from "../hub/socket.ts";
import { clock, fakeReceiver, memorySql, testConfig } from "./helpers.ts";

function socketHub() {
  const base = testConfig(), c = clock();
  const config = { ...base, principals: [...base.principals,
    { name: "worker", profile: "spec" as const, canRead: [], canPublish: [], socket: { binding: "NET", address: "127.0.0.1:1" } }] };
  const hub = new Hub(memorySql(), config, { transport: fakeReceiver().transport, now: c.now });
  const submit = (key: string, over = {}) => hub.board.submit(admin(), { key, title: "title", body: "body", ...over }).taskId;
  return { hub, c, submit, state: (id: string) => hub.board.status(admin(), id) };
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

const pull = { type: "pull", model: "test/v1", capabilities: ["general"] };
type Data = { requestId: string; taskId: string; progress?: { next?: string } };

test("the body goes out only after the receiver pulls; the result is acked and the next task is offered, then the link closes", async () => {
  const { hub, submit, state } = socketHub();
  const one = submit("one"), two = submit("two");
  assert.deepEqual(hub.socketWanted(), ["worker"]);
  const { sock, peer } = pipe();
  const link = new SocketLink(hub, "worker", () => sock), run = link.kick()!;
  assert.deepEqual(await peer.line(), { type: "offer" });
  assert.equal(state(one).state, "waiting");
  await peer.send(pull);
  const first = (await peer.line()).data as Data;
  assert.equal(first.taskId, one);
  await peer.send({ type: "progress", data: { requestId: first.requestId, next: "続き" } });
  await peer.send({ type: "ping", active: [first.requestId] });
  await peer.send({ type: "result", data: { requestId: first.requestId, result: "done", summary: "ok" } });
  assert.deepEqual(await peer.line(), { type: "ack", requestId: first.requestId });
  assert.equal(await run, true);
  assert.equal(state(one).next, "続き");
  assert.equal(state(one).data!.summary, "ok");
  assert.equal(hub.status("worker", false).harnessEvaluation.rows[0]!.model, "test/v1");
  assert.equal(link.alive, false);
  assert.deepEqual(hub.socketWanted(), ["worker"]); // 2 件目のためにつなぎ直す
  hub.board.cancel(admin(), two);
  assert.deepEqual(hub.socketWanted(), []);
});

test("a dropped link resends the open task; a repeated result changes nothing", async () => {
  const { hub, submit, state } = socketHub();
  const id = submit("one"), a = pipe();
  const run = new SocketLink(hub, "worker", () => a.sock).kick()!;
  await a.peer.line();
  await a.peer.send(pull);
  const { requestId } = (await a.peer.line()).data as Data;
  await a.peer.close();
  assert.equal(await run, false);
  const st = hub.status(admin(), true).sockets.find((s) => s.principal === "worker")!;
  assert.equal(st.openJobs, 1);
  assert.ok(st.downSince);
  const b = pipe(), run2 = new SocketLink(hub, "worker", () => b.sock).kick()!;
  assert.equal(((await b.peer.line()).data as Data).requestId, requestId);
  await b.peer.send({ type: "result", data: { requestId, result: "done", summary: "ok" } });
  await b.peer.line();
  assert.equal(await run2, true);
  hub.socketResult("worker", { requestId, result: "failed", summary: "送り直し" });
  assert.equal(state(id).state, "done");
  assert.equal(hub.status(admin(), true).sockets.find((s) => s.principal === "worker")!.downSince, null);
});

test("a cancelled task is stopped; a done without evidence becomes a handoff; a bad progress keeps the link", async () => {
  const { hub, submit, state } = socketHub();
  const id = submit("one", { checks: [{ id: "ok", text: "t" }, { id: "more", text: "u" }] }), { sock, peer } = pipe();
  const run = new SocketLink(hub, "worker", () => sock).kick()!;
  await peer.line();
  await peer.send(pull);
  const { requestId } = (await peer.line()).data as Data;
  await peer.send({ type: "progress", data: { requestId, checks: [{ id: "nope", ok: true, evidence: "e" }] } });
  await peer.send({ type: "result", data: { requestId, result: "done", summary: "全部できた", checks: [{ id: "ok", ok: true, evidence: "e" }] } });
  assert.deepEqual(await peer.line(), { type: "ack", requestId });
  assert.equal(await run, true);
  assert.equal(state(id).state, "waiting");
  assert.equal(state(id).history![0]!.outcome, "handoff");
  assert.match((hub.status(admin(), true).sockets[0]!.lastError as { error: string }).error, /unknown check/);

  const again = pipe(), run2 = new SocketLink(hub, "worker", () => again.sock).kick()!;
  await again.peer.line();
  await again.peer.send(pull);
  const second = (await again.peer.line()).data as Data;
  hub.board.cancel(admin(), id);
  void again.peer.send({ type: "ping" }).catch(() => {});
  assert.deepEqual(await again.peer.line(), { type: "stop", requestId: second.requestId });
  assert.equal(await run2, true);
});

test("a connect error is recorded and nothing is opened when there is no task", async () => {
  const { hub, submit } = socketHub();
  let opened = 0;
  const link = new SocketLink(hub, "worker", () => { opened++; throw new Error("no route"); });
  assert.equal(link.kick(), null);
  submit("one");
  assert.equal(await link.kick(), false);
  assert.equal(opened, 1);
  assert.match((hub.status(admin(), true).sockets[0]!.lastError as { error: string }).error, /no route/);
});

test("self-check raises socket.down after 10 minutes without a link while a task waits", async () => {
  const { hub, c, submit } = socketHub();
  submit("one");
  hub.noteSocket("worker", false, "refused");
  c.add(11 * 60_000);
  assert.ok((await hub.selfCheck()).problems.some((p) => p.key === "socket.down:worker"));
});
