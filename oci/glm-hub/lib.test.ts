import { TOOLS } from "./gpt.ts";
import { readSkill } from "./skills.ts";
import { graphFor, toolsFor } from "./tools.ts";
import { paced, offers, rest, surplus, type Usage } from "./budget.ts";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { outside, shellBlock } from "./guard.ts";
import { capabilities, Daemon, LEASE_MS, limitOf, loadConfig, makeResult, modelName, serveConnection, Store, toTask, type Config, type Notes, type Result, type Task } from "./lib.ts";
import { forHub, Run } from "./notes.ts";
import { branchOf, folderOf, prepare, pushedSince, recentRepos } from "./place.ts";
import { brief, report, work, type Model } from "./work.ts";

// 受け手の記録が標準出力に混ざると、Node 22 の試験の集計がまれに壊れる。
mock.method(console, "log", () => {});

/** 一時フォルダと環境変数の後始末。 */
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

const NOW = Date.parse("2026-12-16T14:00:00Z");
const TASK_ID = "task_" + "0123456789abcdef".repeat(2);
const rid = (c: string) => "req_" + c.repeat(48);
const RID = rid("a");
const DATA = { taskId: TASK_ID, requestId: RID, title: "t", body: "b", stage: "work", kind: "work", minutesLeft: 60 };
const task = (over: Partial<Task> = {}): Task => ({ ...DATA, kind: "work", receivedAt: "2026-12-16T13:00:00Z", ...over });

function config(target: "glm" | "gpt") {
  return loadConfig({
    HOME: "/home/test", GPT_HUB: target === "gpt" ? "1" : undefined,
    GLM_HUB_LISTEN: "127.0.0.1:8830", GLM_HUB_MODEL: "zai/glm-5.4", GLM_HUB_REPOS: "/repos",
  });
}

test("each receiver keeps its own endpoint, state, branch and capabilities", () => {
  const glm = config("glm"), gpt = config("gpt");
  assert.deepEqual([glm.host, glm.port, modelName(glm), branchOf(glm, TASK_ID)], ["127.0.0.1", 8830, "zai/glm-5.4", "glm/01234567"]);
  assert.equal(glm.stateDir, path.join(os.homedir(), ".local/state/glm-hub"));
  assert.deepEqual([gpt.host, gpt.port, modelName(gpt), branchOf(gpt, TASK_ID)], ["127.0.0.1", 8831, "codex/default", "gpt/01234567"]);
  assert.deepEqual([gpt.stateDir, gpt.workDir, gpt.repos], ["/home/test/.local/state/gpt-hub", "/home/test/work/gpt-hub", "/home/test/ghq/github.com"]);
  assert.deepEqual(capabilities(gpt), ["general", "oci-git", "gpt"]);
});

test("toTask checks the shape of a granted task", () => {
  const now = new Date(NOW);
  assert.ok(toTask(DATA, now));
  for (const bad of [{ requestId: "../x" }, { taskId: "../x" }, { taskId: undefined }, { title: "" }, { kind: "asking" }, { stage: "../x" }]) assert.equal(toTask({ ...DATA, ...bad }, now), null);
});

test("limitOf reads the reset time of Z.AI (UTC+8) and Codex", () => {
  assert.equal(limitOf("429 Usage limit reached for 5 hour. Your limit will reset at 2026-12-13 21:57:20")?.at?.toISOString(), "2026-12-13T13:57:20.000Z");
  assert.equal(limitOf("You've hit your usage limit. Try again in 1 day 2 hours 3 minutes.", NOW)?.at?.toISOString(), "2026-12-17T16:03:00.000Z");
  assert.deepEqual(limitOf("Rate limit reached"), {});
  assert.equal(limitOf("connection reset"), null);
});

test("the guard stops risky shell commands and writes outside the folder", () => {
  for (const c of ["git push --force origin glm/x", "git push", "git -C x push origin main", "gh pr merge 3",
    "sudo apt install x", "cd .. && systemctl --user restart x", "npx wrangler deploy", "mise run deploy", "cat ~/.config/glm-hub/secrets.json", "cat ~/.ssh", "echo a\nsudo x", "time sudo x"]) {
    assert.ok(shellBlock(c), c);
  }
  for (const c of ["git diff", "git commit -m 'fix main loop'", "npm test", "go test ./...", "rg cf src"]) {
    assert.equal(shellBlock(c), null, c);
  }
  assert.ok(outside("/w/a", "../b/x"));
  assert.ok(outside("/w/a", "/etc/passwd"));
  assert.ok(!outside("/w/a", "src/x.ts"));
  assert.ok(!outside("/w/a", "/w/a/x"));
});

async function setup(run?: (t: Task, signal: AbortSignal) => Promise<Partial<Result>>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "glm-hub-"));
  const store = new Store(dir);
  await store.init();
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const ran: string[] = [], sent: any[] = [], clock = { now: NOW }, notes: Record<string, Notes> = {};
  const d = new Daemon(store, {
    work: async (t, signal) => { ran.push(t.requestId); return makeResult({ requestId: t.requestId, result: "done", summary: "ok", ...await run?.(t, signal) }); },
    salvage: async (t) => makeResult({ requestId: t.requestId, result: "failed", reason: "interrupted", summary: "止まった" }),
    notes: async (id) => notes[id] ?? null,
    team: (id, team) => new Run(dir, id).meet(team),
    now: () => clock.now,
  });
  return { dir, store, d, ran, sent, clock, notes, link: (m: unknown) => { sent.push(m); } };
}
const until = async (f: () => unknown) => { for (let i = 0; i < 200; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail("待っても成り立たない"); };

test("a task runs once, is kept until acked, and is not rerun when sent again", async () => {
  const x = await setup();
  x.d.conns.add(x.link);
  assert.equal(await x.d.take(DATA), null);
  assert.equal(await x.d.take(DATA), null); // 送り直し
  await x.d.pump();
  assert.deepEqual(x.ran, [RID]);
  assert.deepEqual(x.sent.map((m) => m.type), ["result"]);
  assert.equal((await x.d.unacked()).length, 1);
  await x.d.ack(RID);
  assert.equal((await x.d.unacked()).length, 0);
  assert.equal((await x.d.take(DATA))?.result, "done");
  await x.d.pump();
  assert.equal(x.ran.length, 1);
});

test("a task interrupted by a restart is handed back, not rerun here", async () => {
  const x = await setup();
  await x.store.save(task({ started: true }));
  await x.d.recover();
  await x.d.pump();
  assert.deepEqual(x.ran, []);
  assert.equal((await x.d.unacked())[0]?.reason, "interrupted");
});

test("progress is sent on the heartbeat only when it changed", async () => {
  let end = () => {};
  const x = await setup(() => new Promise((ok) => { end = () => ok({}); }));
  x.d.conns.add(x.link);
  await x.d.take(DATA);
  await until(() => x.ran.length);
  await x.d.beat();
  x.notes[RID] = { next: "テストを直す" };
  await x.d.beat();
  await x.d.beat();
  assert.deepEqual(x.sent.filter((m) => m.type === "progress"), [{ type: "progress", data: { requestId: RID, next: "テストを直す" } }]);
  assert.deepEqual(x.sent[0], { type: "ping", active: [RID] });
  end();
  await x.d.pump();
});

test("work stops when the hub says so, and when the hub is gone longer than the lease", async () => {
  const run = (_: Task, signal: AbortSignal) => new Promise<Partial<Result>>((ok) => signal.addEventListener("abort", () => ok({ result: "failed", reason: "interrupted" })));
  const x = await setup(run);
  await x.d.take(DATA);
  await until(() => x.ran.length);
  x.d.stop(rid("f"), "ほかの依頼");
  x.d.stop(RID, "取り消し");
  await x.d.pump();
  await x.d.ack(RID);
  await x.d.take({ ...DATA, requestId: rid("b") });
  await until(() => x.ran.length === 2);
  await x.d.beat();
  assert.equal((await x.d.unacked()).length, 0);
  x.clock.now += LEASE_MS + 1;
  await x.d.beat();
  await x.d.pump();
  assert.equal((await x.d.unacked())[0]?.reason, "interrupted");
});

test("over TCP: ping on connect, unacked results resent on reconnect", async () => {
  const x = await setup();
  const { d } = x;
  const server = net.createServer((s) => serveConnection(s, d, { model: "zai/glm-5.4", capabilities: async () => ["general", "oci-git", "glm"] }));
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
  a.send({ type: "offer" });
  assert.deepEqual(await a.next("pull"), { type: "pull", model: "zai/glm-5.4", capabilities: ["general", "oci-git", "glm"] });
  a.send({ type: "task", data: DATA });
  await until(() => x.ran.length);
  await d.pump();
  a.s.destroy(); // 返事を受け取る前に切れた
  await new Promise((r) => setTimeout(r, 50));
  const b = await client();
  const res = await b.next("result");
  assert.equal((res.data as Result).requestId, RID);
  b.send({ type: "ack", requestId: RID });
  await until(async () => !(await d.unacked()).length);
  b.s.destroy();
  server.close();
});

test("a repository is opened only through the tool, and the same one only once", async () => {
  const { toolsFor } = await import("./tools.ts");
  const calls: string[] = [];
  const tools = toolsFor({ open: async repo => { calls.push(repo); return "repo"; } });
  await tools.find(t => t.name === "open_repository")!.execute("1", { repo: "example/demo" });
  assert.deepEqual(calls, ["example/demo"]);
});

test("unattended portal calls reject writes before contacting the portal", async () => {
  const { toolsFor } = await import("./tools.ts");
  const read = toolsFor({ open: async () => "" }).find(t => t.name === "amas_read")!;
  await assert.rejects(read.execute("1", { name: "archive_trash", args: "{}" }), /無人実行/);
});

test("MCP initializes and forwards read calls without exposing credentials to tools", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "portal-test-"));
  const previous = process.env.HOME, realFetch = globalThis.fetch;
  try {
    process.env.HOME = home;
    await fs.mkdir(path.join(home, ".config/amas-hub"), { recursive: true });
    await fs.writeFile(path.join(home, ".config/amas-hub/token.json"), JSON.stringify({ access_token: "fixture", expires: Date.now() + 600000 }));
    const calls: string[] = [];
    globalThis.fetch = async (_, options) => {
      const msg = JSON.parse(String(options?.body));
      calls.push(msg.method);
      assert.equal(new Headers(options?.headers).get("authorization"), "Bearer fixture");
      assert.ok(!String(options?.body).includes("fixture"));
      if (!msg.id) return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    };
    const { portal } = await import("./portal.ts?test");
    assert.deepEqual(await portal("tools/call", { name: "portal_list_servers", arguments: {} }), { ok: true });
    assert.deepEqual(calls, ["initialize", "notifications/initialized", "tools/call"]);
  } finally {
    globalThis.fetch = realFetch;
    process.env.HOME = previous;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("only a receiver that passes recent sees the repository list", async () => {
  const { toolsFor } = await import("./tools.ts");
  const open = async () => "x";
  assert.ok(!toolsFor({ open }).some(t => t.name === "recent_repositories"));
  const list = toolsFor({ open, recent: async h => [h] }).find(t => t.name === "recent_repositories")!;
  assert.equal((await list.execute("1", { hours: 26 })).content[0]!.text, "[26]");
});

test("the Code Mode watch is GPT-only and reports unless asked for a dry run", async () => {
  const { toolsFor } = await import("./tools.ts");
  const open = async () => "x", recent = async () => [];
  assert.ok(!toolsFor({ open, recent }).some(t => t.name === "mcp_usage_watch"));
  const watch = toolsFor({ open, recent, watch: async dry => ({ dry }) }).find(t => t.name === "mcp_usage_watch")!;
  assert.equal((await watch.execute("1", {})).content[0]!.text, '{"dry":false}');
  assert.equal((await watch.execute("1", { dry: true })).content[0]!.text, '{"dry":true}');
});

test("pushedSince filters and sorts; bad hours never reach gh", async () => {
  const at = (nameWithOwner: string, pushedAt: string) => ({ nameWithOwner, pushedAt });
  const all = [at("o/new", "2026-12-22T06:00:00Z"), at("o/old", "2026-12-20T00:00:00Z"), at("o/mid", "2026-12-22T01:00:00Z")];
  assert.deepEqual(pushedSince(all, Date.parse("2026-12-21T00:00:00Z")).map(r => r.nameWithOwner), ["o/mid", "o/new"]);
  await assert.rejects(recentRepos(0));
  await assert.rejects(recentRepos(NaN));
});

const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
/** GitHub と手元の clone の代わりになる 2 つ組を作る。 */
async function repos(...names: string[]) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gpt-work-"))), env = { ...process.env };
  for (const who of ["AUTHOR", "COMMITTER"]) Object.assign(process.env, { [`GIT_${who}_NAME`]: "t", [`GIT_${who}_EMAIL`]: "t@example.com" });
  for (const repo of names) {
    const src = path.join(root, "src", repo), clone = path.join(root, "repos", repo);
    await fs.mkdir(src, { recursive: true });
    sh(src, "init", "-q", "-b", "main");
    await fs.writeFile(path.join(src, "f"), "1\n");
    sh(src, "add", "-A"); sh(src, "commit", "-qm", "1");
    await fs.mkdir(path.dirname(clone), { recursive: true });
    sh(root, "clone", "-q", src, clone);
  }
  const cfg = { ...config("gpt"), repos: path.join(root, "repos"), workDir: path.join(root, "work"), stateDir: path.join(root, "state") };
  cleanups.push(async () => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env);
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, cfg };
}
/** 道具を使うモデルの代わり。 */
const fake = (cfg: ReturnType<typeof config>, act: (open: (repo: string) => Promise<string>, save: (n: object) => Promise<unknown>) => Promise<{ text?: string; error?: string }>): Model => async ({ task, run }) => {
  const { opener, saver } = await import("./tools.ts");
  return act(opener(cfg, task, run), saver(task, run));
};
const never = new AbortController().signal;

test("every opened repository gets its own branch; untouched ones are cleaned up; nothing is pushed", async () => {
  const x = await repos("o/a", "o/b", "o/c");
  const r = await work(x.cfg, task({ title: "直す" }), fake(x.cfg, async (open) => {
    for (const repo of ["o/a", "o/b", "o/c"]) { const dir = await open(repo); await fs.writeFile(path.join(dir, "../../scratch"), "x"); if (repo !== "o/c") await fs.writeFile(path.join(dir, "f"), "2\n"); }
    return { text: "終わり" };
  }), never);
  assert.equal(r.result, "done");
  assert.equal(r.commits, 2);
  assert.match(r.summary, /^\[受け手の記録\] o\/a gpt\/01234567: 1 コミット.*\n\[受け手の記録\] o\/b gpt\/01234567: 1 コミット.*\n終わり$/);
  assert.deepEqual(r.artifacts?.map((a) => [a.repo, a.branch, a.commit]), ["o/a", "o/b"].map((repo) => [repo, "gpt/01234567", sh(path.join(x.cfg.repos, repo), "rev-parse", "gpt/01234567")]));
  assert.equal(sh(path.join(x.cfg.repos, "o/c"), "branch", "--list", "gpt/*"), "");
  assert.equal(sh(path.join(x.cfg.repos, "o/a"), "log", "-1", "--format=%s", "gpt/01234567"), "直す");
  assert.equal(sh(path.join(x.root, "src/o/a"), "branch", "--list", "gpt/*"), "");
  await assert.rejects(fs.stat(folderOf(x.cfg, task())));
});

test("a stopped attempt keeps its edits and notes, and the next one continues from them", async () => {
  const x = await repos("o/a");
  const t = task({ checks: [{ id: "tests", text: "通る" }, { id: "docs", text: "書いた" }] });
  // 変更と記録を残したところで受け手が落ちる。
  const run = new Run(x.cfg.stateDir, RID), { opener, saver } = await import("./tools.ts");
  await fs.writeFile(path.join(await opener(x.cfg, t, run)("o/a"), "half"), "途中\n");
  await saver(t, run)({ checks: [{ id: "tests", ok: true, evidence: "npm test 10 pass" }], ruledOut: ["設定の書き換えでは直らない"], next: "README を書く" });
  const stopped = await report(x.cfg, t, run, { interrupted: true });
  assert.deepEqual([stopped.result, stopped.reason, stopped.next, stopped.ruledOut], ["failed", "interrupted", "README を書く", ["設定の書き換えでは直らない"]]);
  assert.equal(stopped.artifacts?.length, 1);

  const again = { ...t, requestId: rid("b"), progress: { artifacts: stopped.artifacts!, next: stopped.next } };
  const r = await work(x.cfg, again, fake(x.cfg, async (open, save) => {
    const dir = await open("o/a");
    assert.equal(await fs.readFile(path.join(dir, "half"), "utf8"), "途中\n");
    await fs.writeFile(path.join(dir, "README"), "x\n");
    assert.deepEqual(await save({ checks: [{ id: "docs", ok: true, evidence: "README" }] }), { saved: true, remaining: ["tests"] });
    await assert.rejects(save({ checks: [{ id: "other", ok: true, evidence: "x" }] }), /無い条件/);
    return { text: "ok" };
  }), never);
  assert.equal(r.commits, 1); // 途中のコミットは、終わったら 1 つにまとめる
  assert.equal(sh(path.join(x.cfg.repos, "o/a"), "log", "-1", "--format=%s", r.branch!), "t");
  assert.match(await brief(again), /README を書く/);

  // 別の受け手は枝を持たないので、記録にあるコミットから自分の枝を切る。
  const glm = { ...x.cfg, target: "glm" as const, workDir: path.join(x.root, "glm") };
  const place = await prepare(glm, { ...again, progress: { artifacts: r.artifacts! } }, "o/a");
  assert.deepEqual([place.branch, sh(place.dir, "rev-parse", "HEAD")], ["glm/01234567", r.artifacts![0]!.commit]);
});

test("a verifier sees the finished commit and cannot change it", async () => {
  const x = await repos("o/a");
  const made = await work(x.cfg, task(), fake(x.cfg, async (open) => { await fs.writeFile(path.join(await open("o/a"), "f"), "2\n"); return { text: "ok" }; }), never);
  const t = task({ stage: "check", kind: "verify", requestId: rid("b"), checks: [{ id: "c", text: "f は 3" }], progress: { artifacts: made.artifacts! } });
  const r = await work(x.cfg, t, fake(x.cfg, async (open, save) => {
    const dir = await open("o/a");
    assert.equal(await fs.readFile(path.join(dir, "f"), "utf8"), "2\n");
    await fs.writeFile(path.join(dir, "f"), "3\n"); // 直してしまっても残らない
    await save({ checks: [{ id: "c", ok: false, evidence: "f は 2 だった" }] });
    return { text: "違う" };
  }), never);
  assert.deepEqual(r.checks, [{ id: "c", ok: false, evidence: "f は 2 だった" }]);
  assert.equal(r.artifacts, undefined);
  assert.equal(sh(path.join(x.cfg.repos, "o/a"), "rev-parse", "gpt/01234567"), made.artifacts![0]!.commit);
  assert.equal(sh(path.join(x.cfg.repos, "o/a"), "worktree", "list").split("\n").length, 1);
});

test("how the model ended decides the outcome", async () => {
  const x = await repos();
  const end = async (act: Parameters<typeof fake>[1], signal = never) => { const r = await work(x.cfg, task({ requestId: rid("0123456789abcdef"[n++]!) }), fake(x.cfg, act), signal); return [r.result, r.reason]; };
  let n = 0;
  assert.deepEqual(await end(async () => ({ error: "Usage limit reached" })), ["failed", "limit"]);
  assert.deepEqual(await end(async () => ({ error: "connection reset" })), ["failed", "error"]);
  assert.deepEqual(await end(async () => { throw new Error("起動できない"); }), ["failed", "error"]);
  assert.deepEqual(await end(async (_, save) => { await save({ question: "A と B のどちらか" }); return { text: "聞く" }; }), ["needs_input", undefined]);
  assert.deepEqual(await end(async (_, save) => { await save({ flow: {}, question: "比べてから直したい" }); return {}; }), ["needs_input", undefined]);
  await assert.rejects(new Run(x.cfg.stateDir, rid("e")).save({ outcome: "agree" }, [], ["ready", "conflict"]), /選べる結果: ready, conflict/);
  const picked = await work(x.cfg, task({ requestId: rid("d"), kind: "merge", outcomes: ["ready", "conflict"] }), fake(x.cfg, async (_, save) => { await save({ outcome: "conflict", question: "どちらにする?", findings: "食い違う" }); return {}; }), never);
  assert.deepEqual([picked.result, picked.outcome, picked.question], ["done", "conflict", "どちらにする?"]);
  assert.deepEqual(await end(async () => ({ error: "aborted" }), AbortSignal.abort()), ["failed", "interrupted"]);
});

test("notes stay within what the hub accepts", async () => {
  const many = Array.from({ length: 15 }, (_, i) => `決めたこと ${i}`);
  assert.deepEqual(forHub({ decisions: many, ruledOut: [], question: "x" }), { decisions: many.slice(-10) });
});

test("GPT cannot read logins, even ones added later", async () => {
  const { hidden, permissions } = await import("./sandbox.ts");
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gpt-home-")));
  try {
    for (const f of [".ssh/id", ".npmrc", ".later/token", ".cargo/credentials.toml", ".cargo/bin/cargo", ".config/gh/hosts.yml", ".config/mise/nvim/init.lua",
      ".local/share/mise/node", ".local/share/opencode/auth.json", ".local/state/x", "ghq/r/f"]) {
      await fs.mkdir(path.dirname(path.join(home, f)), { recursive: true });
      await fs.writeFile(path.join(home, f), "");
    }
    await fs.symlink(path.join(home, ".config/mise/nvim"), path.join(home, ".config/nvim"));
    await fs.symlink(path.join(home, "nowhere"), path.join(home, ".broken"));
    const deny = await hidden(home);
    assert.deepEqual(deny.map((p) => path.relative(home, p)), [".cargo/credentials.toml", ".config/gh", ".later", ".local/share/opencode", ".local/state/x", ".npmrc", ".ssh"]);
    assert.ok(permissions(deny).some((a) => a.includes(JSON.stringify(home + "/.ssh") + '="deny"')));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("週次の対象スキルだけを検査後に main へ反映する", async () => {
  const { config: hub } = await import("../../cloudflare/event-hub/src/config.ts");
  const watch = hub.schedules!.find(s => s.id === "mcp-code-mode")!.task;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "watch-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    const file = "claude/plugins/dotfiles/skills/reach/SKILL.md";
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), "old\n");
    await fs.writeFile(path.join(root, "claude/skills-check.sh"), "grep -q new " + file + "\n");
    git("init", "-q", "-b", "main");
    git("config", "user.name", "test"); git("config", "user.email", "test@example.org");
    git("add", "claude"); git("commit", "-qm", "base");
    git("clone", "-q", "--bare", ".", "target.git");
    git("remote", "add", "origin", "https://github.com/gw31415/dotfiles.git");
    git("remote", "set-url", "--push", "origin", path.join(root, "target.git"));
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    for (const [i, name] of ["other", file, file].entries()) {
      const branch = "gpt/test" + i, dir = path.join(root, String(i));
      git("worktree", "add", "-q", "-b", branch, dir);
      await fs.writeFile(path.join(dir, name), i === 1 ? "invalid\n" : "new\n");
      const t = task({ ...watch, requestId: rid(String(i)) }), run = new Run(path.join(root, "state"), t.requestId);
      await run.addPlace({ repo: "gw31415/dotfiles", branch, dir, repoDir: root });
      const r = await report({ ...config("gpt"), workDir: path.join(root, "work") }, t, run, { text: "ok" });
      assert.equal(r.result, i === 2 ? "done" : "failed", r.summary);
      assert.equal(git("--git-dir=target.git", "rev-parse", "main"), i === 2 ? r.artifacts![0]!.commit : git("rev-parse", "main"));
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("GPT に渡す道具は、どれも承認待ちで止まらない", async () => {
  const any = async () => null;
  const names = toolsFor({ open: async () => "", save: any, recent: any, watch: any, review: any, graph: { read: any, edit: any } }).map((t) => t.name);
  assert.deepEqual([...TOOLS].sort(), names.sort());
});

test("急がない仕事は、契約の枠がこのままだと余るときだけ取る", () => {
  const now = Date.parse("2027-01-02T00:00:00Z"), H = 3_600_000;
  const u = (provider: string, windowMinutes: number, remainingPct: number, hours: number, age = 0): Usage => ({ asOf: new Date(now - age).toISOString(), plans: [{ provider, windows: [{ windowMinutes, remainingPct, resetAt: new Date(now + hours * H).toISOString() }] }] });
  const week = (pct: number, hours: number, age = 0) => surplus(u("openai", 10080, pct, hours, age), "openai", now);
  assert.equal(week(5, 150), false); // 残り少ない
  assert.equal(week(80, 140), false); // 戻るまで長く、ふつうの速さで使い切る
  assert.equal(week(40, 24), true); // 明日戻るのに 4 割余っている
  assert.equal(week(14, 2), false);
  assert.equal(week(3, -0.1), true); // もう戻った
  assert.equal(week(40, 24, H), false); // 古い値では決めない
  const five = (pct: number, hours: number) => surplus(u("zai", 300, pct, hours), "zai", now);
  assert.deepEqual([five(100, 5), five(45, 4), five(35, 4), five(35, 1)], [true, true, false, true]);
  assert.equal(surplus(null, "zai", now), false);
});

test("OpenAI の API は、鍵があるときに急がない仕事だけを取り、上限に当たったら休む", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openai-hub-"));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const cfg = { target: "openai", stateDir: dir } as Config, base = ["general", "oci-git", "openai"];
  assert.deepEqual(await offers(cfg, base, async () => undefined, NOW), []);
  assert.deepEqual(await offers(cfg, base, async () => "sk-x", NOW), ["spare"]);
  assert.deepEqual(limitOf("429 You exceeded your current quota, please check your plan (insufficient_quota)"), {});
  await rest(cfg, makeResult({ requestId: RID, result: "failed", reason: "limit", summary: "s" }), NOW);
  assert.deepEqual(await offers(cfg, base, async () => "sk-x", NOW + 30 * 60_000), []);
  assert.deepEqual(await offers(cfg, base, async () => "sk-x", NOW + 61 * 60_000), ["spare"]);
  // 月の額は日割りで使う。先に進みすぎたら、追いつくまで取らない。
  const at = (day: number) => Date.UTC(2027, 0, day), monthly = { ...cfg, monthlyUsd: 31 } as Config;
  await fs.mkdir(path.join(dir, "sessions"));
  await fs.writeFile(path.join(dir, "sessions/2027-01-02T00-00-00-000Z_a.jsonl"), [2, 3].map((total) => JSON.stringify({ type: "message", message: { usage: { cost: { total } } } })).join("\n") + "\n{");
  assert.deepEqual([await paced(monthly, at(2)), await paced(monthly, at(4)), await paced(monthly, Date.UTC(2027, 1, 1))], [false, true, true]);
});

test("専門家は役と仲間の記録を受け取り、保存するたびに今の仲間の記録が返る", async () => {
  const x = await setup(), run = new Run(x.dir, RID), t = task({ kind: "investigate", role: "速さの専門家", team: [{ id: "safety", state: "working" }] } as Partial<Task>);
  assert.match(await brief(t), /あなたの役: 速さの専門家[\s\S]*"safety"/);
  assert.equal((await run.save({ notes: ["safety へ: 消してよいか"] }, [])).team, undefined);
  await x.d.deps.team(RID, [{ id: "safety", findings: "消すと戻せない" }]);
  assert.deepEqual((await run.save({ findings: "遅いのは読み込み" }, [])).team, [{ id: "safety", findings: "消すと戻せない" }]);
  assert.deepEqual(forHub((await run.notes())!).notes, ["safety へ: 消してよいか"]);
  // 専門家を決めるのは recruit だけ。取れる担当のいない指名は、その場で断る。
  const experts = [{ id: "a", role: "r", do: "d" }, { id: "b", role: "r", do: "d", capability: "wizard" }];
  await assert.rejects(run.save({ experts }, []), /recruit の段階だけ/);
  await assert.rejects(run.save({ experts }, [], [], ["spare"]), /wizard を取れる担当がいない/);
});

test("グラフを直せるのは graph_edit を渡された点だけで、書いたのが担当だと必ず伝わる", () => {
  assert.equal(graphFor(task({ stage: "think" })).edit, undefined);
  assert.ok(graphFor(task({ kind: "investigate", tools: ["graph_edit"] })).edit);
});

test("本文は点のコンテキストから組み立て、スキルは名前で引いてその場で読む", async () => {
  const text = await brief(task({ kind: "investigate", role: "r", skills: ["graph-think", "dev:write-code-with-intent", "no-such"], outcomes: ["moot", "ready"] }));
  for (const name of ["basics", "investigate", "expert", "graph-think", "dev:write-code-with-intent"]) assert.match(text, new RegExp(`## ${name}\\n\\n[^(]`));
  assert.match(text, /## no-such\n\n\(このスキルは見つからなかった/);
  assert.match(text, /選べる結果: moot・ready/);
  assert.match(JSON.stringify(await readSkill(undefined, "graph-think")), /自律グラフ/);
  await assert.rejects(readSkill("../secrets"), /無い/);
});

test("ループ: 条件がそろうまで同じ担当を動かし続け、進みが無ければ止める", async () => {
  const x = await repos("o/a"), checks = [{ id: "one", text: "1" }, { id: "two", text: "2" }], never = new AbortController().signal;
  const seen: string[] = [];
  const step = (acts: object[]) => async ({ prompt, run }: Parameters<Model>[0]) => { seen.push(prompt); const a = acts[seen.length - 1]; if (a) await run.save(a, checks); return { text: `t${seen.length}` }; };
  const ok = (id: string) => ({ checks: [{ id, ok: true, evidence: "e" }] });
  const r = await work(x.cfg, task({ checks }), step([ok("one"), ok("two"), {}]), never);
  assert.deepEqual([seen.length, r.checks?.length], [2, 2]);
  assert.match(seen[1]!, /"missing":\["two"\]/);
  seen.length = 0;
  await work(x.cfg, task({ checks, requestId: rid("c"), taskId: "task_" + "c".repeat(32) }), step([ok("one")]), never);
  assert.equal(seen.length, 2); // 2 回目で何も増えなかった
  seen.length = 0;
  await work(x.cfg, task({ checks, turns: 1, requestId: rid("d"), taskId: "task_" + "d".repeat(32) }), step([ok("one"), ok("two")]), never);
  assert.equal(seen.length, 1);
});
