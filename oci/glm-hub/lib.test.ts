import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { resolveRepo, Daemon, limitOf, outside, serveConnection, shellBlock, Store, toTask, type Result, type Task } from "./lib.ts";

const NOW = Date.parse("2026-12-16T14:00:00Z");

test("toTask checks the request", () => {
  const now = new Date(NOW);
  assert.ok(toTask({ requestId: "req_0123456789abcdef01234567", title: "t", body: "b", repo: "gw31415/dotfiles" }, now));
  assert.equal(toTask({ requestId: "../x", title: "t", body: "b" }, now), null);
  assert.equal(toTask({ requestId: "req_0123456789abcdef", title: "t", body: "b", repo: "a/.." }, now), null);
  assert.equal(toTask({ requestId: "req_0123456789abcdef", title: "", body: "b" }, now), null);
});

test("limitOf reads Z.AI's reset time (UTC+8)", () => {
  const l = limitOf("429 Usage limit reached for 5 hour. Your limit will reset at 2026-12-13 21:57:20");
  assert.equal(l?.at?.toISOString(), "2026-12-13T13:57:20.000Z");
  assert.deepEqual(limitOf("Rate limit reached"), {});
  assert.equal(limitOf("connection reset"), null);
});

test("the guard stops risky shell commands and writes outside the folder", () => {
  for (const c of ["git push --force origin glm/x", "git push origin main", "git push -f", "git push origin :glm/x", "gh pr merge 3",
    "sudo apt install x", "cd .. && systemctl --user restart x", "npx wrangler deploy", "mise run deploy", "cat ~/.config/glm-hub/secrets.json"]) {
    assert.ok(shellBlock(c), c);
  }
  for (const c of ["git push -u origin glm/abcd1234", "git commit -m 'fix main loop'", "npm test", "go test ./...", "rg cf src"]) {
    assert.equal(shellBlock(c), null, c);
  }
  assert.ok(outside("/w/a", "../b/x"));
  assert.ok(outside("/w/a", "/etc/passwd"));
  assert.ok(!outside("/w/a", "src/x.ts"));
  assert.ok(!outside("/w/a", "/w/a/x"));
});

const RID = "req_0123456789abcdef01234567";
const DATA = { requestId: RID, requestedAt: "2026-12-16T13:59:59Z", title: "t", body: "b" };

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "glm-hub-"));
  const store = new Store(dir);
  await store.init();
  const ran: string[] = [];
  const sent: Result[] = [];
  const d = new Daemon(store, {
    work: async (t: Task) => { ran.push(t.requestId); return { requestId: t.requestId, result: "done", summary: "ok", commits: 1, finishedAt: "2026-12-16T14:00:05Z" }; },
    deliver: (r) => { sent.push(r); },
    now: () => new Date(NOW),
  });
  return { dir, store, d, ran, sent };
}

test("a task is queued once, run once, kept until acked, and never rerun after a crash", async () => {
  const { dir, store, d, ran, sent } = await setup();
  assert.deepEqual(await d.take("glm.task.requested", DATA), [{ type: "accepted", requestId: RID }]);
  assert.deepEqual(await d.take("glm.task.requested", DATA), [{ type: "accepted", requestId: RID }]); // 送り直し
  assert.deepEqual(await d.take("other", DATA), []);
  await d.pump();
  assert.deepEqual(ran, [RID]);
  assert.equal(sent.length, 1);
  assert.equal((await d.unacked()).length, 1); // ack までは送り直す
  await d.ack(RID);
  assert.equal((await d.unacked()).length, 0);
  // ack の後に同じ依頼が来たら、走らせずに返事を返し直す。
  const again = await d.take("glm.task.requested", DATA);
  assert.equal(again[1]?.type, "result");
  await d.pump();
  assert.equal(ran.length, 1);

  // 始めたまま止まった依頼は走らせ直さず failed を返す。
  const crashed: Task = { requestId: "req_aaaaaaaaaaaaaaaaaaaaaaaa", title: "t", body: "b", receivedAt: "2026-12-16T13:00:00Z", started: true };
  await store.save(crashed);
  await d.recover();
  await d.pump();
  assert.equal(ran.length, 1);
  assert.equal((await d.unacked())[0]?.result, "failed");
  await fs.rm(dir, { recursive: true, force: true });
});

test("over TCP: ping on connect, accepted for a task, unacked results resent on reconnect", async () => {
  const { dir, d } = await setup();
  const conns = new Set<(m: unknown) => void>();
  const server = net.createServer((s) => serveConnection(s, d, conns));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as net.AddressInfo).port;
  const client = async () => {
    const s = net.connect(port, "127.0.0.1");
    let buf = "";
    const lines: Record<string, unknown>[] = [];
    const waiters: (() => void)[] = [];
    s.on("data", (c) => {
      buf += c.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) { lines.push(JSON.parse(buf.slice(0, nl))); buf = buf.slice(nl + 1); waiters.splice(0).forEach((w) => w()); }
    });
    const next = async (type: string) => {
      for (;;) {
        const i = lines.findIndex((l) => l.type === type);
        if (i >= 0) return lines.splice(i, 1)[0]!;
        await new Promise<void>((r) => waiters.push(r));
      }
    };
    await new Promise<void>((r) => s.on("connect", () => r()));
    return { s, next, send: (m: unknown) => s.write(JSON.stringify(m) + "\n") };
  };
  const a = await client();
  assert.equal((await a.next("ping")).type, "ping");
  a.send({ type: "task", name: "glm.task.requested", data: DATA });
  assert.deepEqual(await a.next("accepted"), { type: "accepted", requestId: RID });
  await d.pump();
  a.s.destroy(); // 返事を受け取る前に切れた
  await new Promise((r) => setTimeout(r, 50));
  const b = await client();
  const res = await b.next("result");
  assert.equal((res.data as Result).requestId, RID);
  b.send({ type: "ack", requestId: RID });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await d.unacked()).length, 0);
  b.s.destroy();
  server.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test("resolveRepo handles prose, file paths, repeated references and ambiguity", () => {
  const repo = (body: string) => resolveRepo({ title: "相談", body, receivedAt: "", requestId: "" }, "/nonexistent");
  assert.equal(repo("src/main.ts と a/b を比較"), undefined);
  assert.equal(repo("gw31415/demo の src/main.ts を変更"), "gw31415/demo");
  assert.equal(repo("https://github.com/other/repo.git を修正"), "other/repo");
  assert.equal(repo("gw31415/demo と https://github.com/gw31415/demo/issues/1"), "gw31415/demo");
  assert.throws(() => repo("gw31415/demo と github.com/other/repo"), /複数/);
});
