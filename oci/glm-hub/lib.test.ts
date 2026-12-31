import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { execFileSync } from "node:child_process";
import { Daemon, branchOf, loadConfig, receiver, makeResult, limitOf, outside, prepare, pushedSince, recentRepos, serveConnection, shellBlock, Store, toTask, type Result, type Task } from "./lib.ts";

const NOW = Date.parse("2026-12-16T14:00:00Z");

function config(target: "glm" | "gpt") {
  return loadConfig({
    HOME: "/home/test", GPT_HUB: target === "gpt" ? "1" : undefined,
    GLM_HUB_LISTEN: "127.0.0.1:8830", GLM_HUB_MODEL: "zai/glm-5.4", GLM_HUB_REPOS: "/repos",
  });
}

test("GLM keeps its events, branch prefix, endpoint and state", () => {
  const cfg = config("glm");
  assert.equal(cfg.host, "127.0.0.1");
  assert.equal(cfg.port, 8830);
  assert.equal(cfg.stateDir, path.join(os.homedir(), ".local/state/glm-hub"));
  assert.deepEqual(receiver(cfg), {
    EVENT: "glm.task.requested", RESULT: "glm.task.finished", branchPrefix: "glm/",
    model: "zai/glm-5.4", capabilities: ["general", "oci-git", "glm"],
  });
  assert.equal(branchOf({ ...cfg, provider: "codex" }, RID), "glm/01234567");
});

test("GPT keeps its own defaults even with GLM settings", () => {
  const cfg = config("gpt");
  assert.equal(cfg.host, "127.0.0.1");
  assert.equal(cfg.port, 8831);
  assert.equal(branchOf(cfg, RID), "gpt/01234567");
  assert.equal(cfg.stateDir, "/home/test/.local/state/gpt-hub");
  assert.equal(cfg.workDir, "/home/test/work/gpt-hub");
  assert.equal(cfg.repos, "/home/test/ghq/github.com");
  assert.equal(cfg.secretsFile, "");
  assert.deepEqual(receiver(cfg), {
    EVENT: "gpt.task.requested", RESULT: "gpt.task.finished", branchPrefix: "gpt/",
    model: "codex/default", capabilities: ["general", "oci-git", "gpt"],
  });
});

test("makeResult preserves the summary and sets the completion time", () => {
  const fields = { requestId: RID, result: "done" as const, summary: "a".repeat(3998) + "😀" };
  assert.deepEqual(makeResult(fields, new Date(NOW)), { ...fields, finishedAt: new Date(NOW).toISOString() });
});

test("toTask checks the request", () => {
  const now = new Date(NOW);
  assert.ok(toTask({ requestId: "req_0123456789abcdef01234567", title: "t", body: "b" }, now));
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

async function setup(cfg = config("glm")) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "glm-hub-"));
  const store = new Store(dir);
  await store.init();
  const ran: string[] = [];
  const sent: Result[] = [];
  const d = new Daemon(store, {
    work: async (t: Task) => { ran.push(t.requestId); return { requestId: t.requestId, result: "done", summary: "ok", commits: 1, finishedAt: "2026-12-16T14:00:05Z" }; },
    deliver: (r) => { sent.push(r); },
    now: () => new Date(NOW),
  }, cfg);
  return { dir, store, d, ran, sent };
}

test("GPT accepts claimed tasks and replies with its own result event", async () => {
  const { dir, d, ran } = await setup(config("gpt"));
  try {
    assert.deepEqual(await d.take("glm.task.requested", DATA), []);
    assert.deepEqual(await d.take("tasks.claimed", DATA), [{ type: "accepted", requestId: RID }]);
    await d.pump();
    await d.ack(RID);
    const reply = (await d.take("gpt.task.requested", DATA))[1];
    assert.ok(reply?.type === "result");
    assert.equal(reply.name, "gpt.task.finished");
    assert.deepEqual(ran, [RID]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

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
  a.send({ type: "offer" });
  assert.deepEqual(await a.next("pull"), { type: "pull", model: "zai/glm-5.4", capabilities: ["general", "oci-git", "glm"] });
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

test("a repository mention does not start a checkout", async () => {
  const { toolsFor } = await import("./tools.ts");
  const task = toTask({ requestId: "req_0123456789abcdef01234567", title: "質問", body: "gw31415/demo と https://github.com/example/demo" }, new Date());
  assert.equal(task?.repo, undefined);
  const calls: string[] = [];
  const tools = toolsFor(async repo => { calls.push(repo); return "repo"; });
  assert.deepEqual(calls, []);
  await tools.find(t => t.name === "open_repository")!.execute("1", { repo: "example/demo" });
  assert.deepEqual(calls, ["example/demo"]);
});

test("unattended portal calls reject writes before contacting the portal", async () => {
  const { toolsFor } = await import("./tools.ts");
  const read = toolsFor(async () => "").find(t => t.name === "amas_read")!;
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
  assert.ok(!toolsFor(open).some(t => t.name === "recent_repositories"));
  const list = toolsFor(open, async h => [h]).find(t => t.name === "recent_repositories")!;
  assert.equal((await list.execute("1", { hours: 26 })).content[0]!.text, "[26]");
});

test("the Code Mode watch is GPT-only and reports unless asked for a dry run", async () => {
  const { toolsFor } = await import("./tools.ts");
  const open = async () => "x", recent = async () => [];
  assert.ok(!toolsFor(open, recent).some(t => t.name === "mcp_usage_watch"));
  const watch = toolsFor(open, recent, async dry => ({ dry })).find(t => t.name === "mcp_usage_watch")!;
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

test("every opened repository gets its own branch; untouched ones are cleaned up", async () => {
  const { record } = await import("./gpt.ts");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gpt-record-"));
  const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd, encoding: "utf8" }).trim();
  const id = "req_0123456789abcdef01234567";
  const cfg = { ...config("gpt"), repos: path.join(root, "repos"), workDir: path.join(root, "work") };
  const env = { ...process.env };
  Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" });
  try {
    const opened = [];
    for (const repo of ["o/a", "o/b", "o/c"]) {
      const src = path.join(root, "src", repo), clone = path.join(root, "repos", repo);
      await fs.mkdir(src, { recursive: true });
      git(src, "init", "-q", "-b", "main");
      await fs.writeFile(path.join(src, "f"), "1\n");
      git(src, "add", "-A"); git(src, "commit", "-qm", "1");
      await fs.mkdir(path.dirname(clone), { recursive: true });
      git(root, "clone", "-q", src, clone);
      opened.push({ repo, place: await prepare(cfg, { requestId: id, title: "t", body: "b", receivedAt: "", repo }) });
    }
    for (const i of [0, 1]) await fs.writeFile(path.join(opened[i]!.place.dir, "f"), "2\n");
    const task: Task = { requestId: id, title: "直す", body: "b", receivedAt: "" };
    const r = await record(task, { requestId: id, result: "done", summary: "終わり", finishedAt: "" }, opened);
    assert.equal(r.result, "done");
    assert.equal(r.commits, 2);
    assert.equal(r.repo, undefined);
    assert.match(r.summary, /^\[受け手の記録\] o\/a gpt\/01234567: 1 コミット.*\n\[受け手の記録\] o\/b gpt\/01234567: 1 コミット.*\n終わり$/);
    const branch = (repo: string) => git(path.join(root, "repos", repo), "branch", "--list", "gpt/*").replace(/^[+* ]+/, "");
    assert.deepEqual(["o/a", "o/b", "o/c"].map(branch), ["gpt/01234567", "gpt/01234567", ""]);
    assert.equal(git(path.join(root, "repos/o/a"), "log", "-1", "--format=%s", "gpt/01234567"), "直す");
    assert.equal(git(path.join(root, "src/o/a"), "branch", "--list", "gpt/*"), ""); // push しない
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env);
    await fs.rm(root, { recursive: true, force: true });
  }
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
  const { record } = await import("./gpt.ts");
  const { config } = await import("../../cloudflare/event-hub/src/config.ts");
  const watch = config.schedules!.find(s => s.id === "mcp-code-mode")!.task;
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
    for (const [i, name] of ["other", file, file].entries()) {
      const branch = "gpt/test" + i, dir = path.join(root, String(i));
      git("worktree", "add", "-q", "-b", branch, dir);
      await fs.writeFile(path.join(dir, name), i === 1 ? "invalid\n" : "new\n");
      const requestId = "req_0123456789abcdef01234567";
      const r = await record({ ...watch, requestId, receivedAt: "" },
        { requestId, result: "done", summary: "ok", finishedAt: "" },
        [{ repo: "gw31415/dotfiles", place: { branch, dir, repoDir: root } }]);
      assert.equal(r.result, i === 2 ? "done" : "failed", r.summary);
      assert.equal(git("--git-dir=target.git", "rev-parse", "main"), git("rev-parse", i === 2 ? branch : "main"));
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
