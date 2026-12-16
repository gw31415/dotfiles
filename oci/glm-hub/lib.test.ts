import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Daemon, limitOf, outside, shellBlock, sign, Store, toTask, verify, type Result, type Task } from "./lib.ts";

const SECRET = "whsec_" + Buffer.alloc(32, 7).toString("base64");
const NOW = Date.parse("2026-12-16T14:00:00Z");

function signed(secret: string, body: string, ts = String(NOW / 1000)) {
  return { "webhook-id": "msg_1", "webhook-timestamp": ts, "webhook-signature": `v1,${sign(secret, "msg_1", ts, body)}` };
}

test("verify accepts only a fresh, correct signature", () => {
  const body = '{"a":1}';
  const h = signed(SECRET, body);
  assert.ok(verify(SECRET, h["webhook-id"], h["webhook-timestamp"], h["webhook-signature"], body, NOW));
  assert.ok(!verify(SECRET, h["webhook-id"], h["webhook-timestamp"], h["webhook-signature"], '{"a":2}', NOW));
  assert.ok(!verify(SECRET, h["webhook-id"], h["webhook-timestamp"], h["webhook-signature"], body, NOW + 10 * 60_000));
  assert.ok(!verify(SECRET, h["webhook-id"], h["webhook-timestamp"], undefined, body, NOW));
});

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

test("a task is queued once, run once, and never rerun after a crash", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "glm-hub-"));
  const store = new Store(dir);
  await store.init();
  const st = await store.state();
  const ran: string[] = [];
  const sent: Result[] = [];
  const d = new Daemon(store, {
    work: async (t: Task) => { ran.push(t.requestId); return { requestId: t.requestId, result: "done", summary: "ok", commits: 1, finishedAt: "2026-12-16T14:00:05Z" }; },
    publish: async (r) => { sent.push(r); },
    now: () => new Date(NOW),
  });
  const ch = JSON.stringify({ type: "verification", challenge: "c1" });
  assert.deepEqual(await d.hook(signed(st.secret, ch), ch), [200, { challenge: "c1" }]);
  assert.equal((await d.hook(signed(SECRET, ch), ch))[0], 401);

  const ev = JSON.stringify({ eventId: "e1", name: "glm.task.requested", cursor: "5",
    data: { requestId: "req_0123456789abcdef01234567", requestedAt: "2026-12-16T13:59:59Z", title: "t", body: "b" } });
  await d.hook(signed(st.secret, ev), ev);
  await d.hook(signed(st.secret, ev), ev); // 再送
  await d.pump();
  assert.deepEqual(ran, ["req_0123456789abcdef01234567"]);
  assert.equal(sent.length, 1);
  assert.equal((await store.state()).cursor, "5");
  await d.hook(signed(st.secret, ev), ev); // 終わった後の再送
  await d.pump();
  assert.equal(ran.length, 1);

  // 始めたまま止まった依頼は走らせ直さず failed を返す。
  const crashed: Task = { requestId: "req_aaaaaaaaaaaaaaaaaaaaaaaa", title: "t", body: "b", receivedAt: "2026-12-16T13:00:00Z", started: true };
  await store.save(crashed);
  await d.recover();
  await d.pump();
  assert.equal(ran.length, 1);
  assert.equal(sent.at(-1)?.result, "failed");
  await fs.rm(dir, { recursive: true, force: true });
});
