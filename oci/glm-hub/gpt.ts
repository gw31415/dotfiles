import { config } from "../../cloudflare/event-hub/src/config.ts";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { caches, hidden, permissions } from "./sandbox.ts";
import { guidance } from "./tools.ts";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import { makeResult, measure, type Config, type Place, type Result, type Task } from "./lib.ts";

// 質問は引数やログに出さず標準入力で渡し、最終回答だけを返す。
async function invoke(t: Task, workspace: string, options: string): Promise<Result> {
  const requestId = t.requestId;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(tmpdir() + "/gpt-hub-");
    const file = dir + "/answer";
    const limits = permissions(await hidden(homedir()));
    await new Promise<void>((resolve, reject) => {
      const child = execFile("codex", [
        "exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check",
        "-c", "mcp_servers.amas.command=" + JSON.stringify(process.execPath),
        "-c", "mcp_servers.amas.args=" + JSON.stringify([fileURLToPath(new URL("./tools.ts", import.meta.url)), options]),
        "-c", "mcp_servers.amas.required=true",
        "-c", 'mcp_servers.amas.tools.amas_read.approval_mode="approve"',
        "-c", 'mcp_servers.amas.tools.amas_search.approval_mode="approve"',
        "-c", 'mcp_servers.amas.tools.open_repository.approval_mode="approve"',
        "-c", 'mcp_servers.amas.tools.recent_repositories.approval_mode="approve"',
        "-c", 'mcp_servers.amas.tools.mcp_usage_watch.approval_mode="approve"',
        "--disable", "multi_agent",
        ...limits, "-c", 'approval_policy="never"', "-o", file, "-"
      ], { cwd: workspace, env: { ...process.env, ...caches(dir!) }, timeout: 10_800_000, killSignal: "SIGKILL" }, err => err ? reject(err) : resolve());
      child.stdin!.on("error", reject);
      const instruction = guidance + " 作業は専用フォルダ内のみ。秘密を扱わない。ネットワークは、依存をロックファイルのとおりに入れることと、公開の資料を読むことにだけ使う。コードやデータを外へ送らない。git 操作は参照のみ。コミットは受信側が行う。push・デプロイ禁止。結果と未確認事項を簡潔に報告する。";
      child.stdin!.end([instruction, t.title, t.body].join("\n"));
    });
    const text = (await readFile(file, "utf8")).trim();
    if (!text) throw new Error("empty");
    const summary = text.length <= 4000 ? text : text.slice(0, 3999).toWellFormed() + "…";
    return makeResult({ requestId, result: "done", summary });
  } catch (e) {
    const timeout = (e as { killed?: boolean }).killed;
    return makeResult({ requestId, result: "failed", reason: timeout ? "timeout" : "error",
      summary: timeout ? "3時間でタイムアウト" : "Codex の回答を取得できませんでした。" });
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

import { promisify } from "node:util";
const run = promisify(execFile);

export async function answer(t: Task, cfg: Config): Promise<Result> {
  const workspace = cfg.workDir + "/" + t.requestId;
  const base = { requestId: t.requestId };
  let result: Result, opened: { repo: string; place: Place }[];
  try {
    await mkdir(workspace, { recursive: true });
    const record = cfg.stateDir + "/" + t.requestId + ".checkout";
    await mkdir(cfg.stateDir, { recursive: true });
    result = await invoke(t, workspace, JSON.stringify({ cfg, task: base, record }));
    const data = await readFile(record, "utf8").catch((e) => {
      if (e.code !== "ENOENT") throw e;
      return "";
    });
    if (!data) return result;
    opened = JSON.parse(data);
    await rm(record);
  } catch {
    return makeResult({ ...base, result: "failed", reason: "error", summary: "作業場所を確認できませんでした" });
  }
  return record(t, result, opened);
}

/** 開いたリポジトリごとに変更を専用の枝へコミットし、数えて返事に付ける。1 つの失敗でほかを止めない。 */
export async function record(t: Task, result: Result, opened: { repo: string; place: Place }[]): Promise<Result> {
  const base = { requestId: t.requestId };
  const watch = config.schedules!.find(s => s.id === "mcp-code-mode")!.task;
  const publish = t.title === watch.title && t.body === watch.body;
  let applied = "";
  const changes: { repo: string; branch: string; commits: number; diffstat?: string; note?: string }[] = [];
  for (const { repo, place } of opened) {
    const branch = place.branch!;
    try {
      // Codex の sandbox では .git を保護したままにし、専用の枝にだけ記録する。
      const git = async (...args: string[]) => (await run("git", args, { cwd: place.dir })).stdout.trim();
      if (await git("branch", "--show-current") !== branch) throw new Error("branch changed");
      if (result.result === "done" && await git("status", "--porcelain")) {
        await git("add", "-A");
        await git("commit", "-m", t.title);
        if (publish) {
          // 対象外の変更や古い基点を含む枝は手元に残す。
          const sha = await git("rev-parse", "HEAD");
          const base = await git("rev-parse", "origin/main");
          const files = await git("diff", "--no-renames", "--name-only", base, sha);
          if (opened.length !== 1 || repo !== "gw31415/dotfiles" ||
              await git("remote", "get-url", "origin") !== "https://github.com/gw31415/dotfiles.git" ||
              await git("show", "-s", "--format=%P", sha) !== base ||
              !/^(claude\/plugins\/dotfiles\/skills\/(reach|rex-cleanup)|oci\/plugins\/oci\/skills\/(host-cli-first-run|mcp-portal)|pi\/plugins\/home\/skills\/home)\/SKILL\.md$/.test(files) ||
              !(await git("diff", "--raw", base, sha)).startsWith(":100644 100644 ") ||
              await git("diff", "--name-status", base, sha) !== "M\t" + files) throw new Error("unexpected skill change");
          await git("diff", "--check", base, sha);
          await run("sh", ["claude/skills-check.sh"], { cwd: place.dir, timeout: 90000 });
          await git("push", "origin", sha + ":refs/heads/main");
          applied = "main に自動反映 " + sha;
        }
      }
      const m = applied ? { commits: 1, diffstat: await git("diff", "--shortstat", "HEAD^", "HEAD") } : await measure(place);
      if (applied) await git("worktree", "remove", place.dir);
      if (m.commits || m.note) changes.push({ repo, branch, ...m });
    } catch {
      changes.push({ repo, branch, commits: 0, note: "変更の記録・検査・反映または集計に失敗。作業場所を確認してください。" });
    }
  }
  const broken = changes.some((c) => c.note && !c.commits);
  const lines = opened.length > 1 || broken
    ? changes.map((c) => `[受け手の記録] ${c.repo} ${c.branch}: ${c.commits} コミット${c.diffstat ? " " + c.diffstat : ""}${c.note ? " " + c.note : ""}`)
    : changes.flatMap((c) => c.note ?? []);
  const one = opened.length === 1 ? { repo: opened[0]!.repo, ...(changes[0] ? { branch: changes[0].branch } : {}) } : {};
  const diffstat = opened.length === 1 ? changes[0]?.diffstat : undefined;
  return makeResult({ ...result, ...base, ...one, ...(broken && opened.length === 1 ? { result: "failed" as const, reason: "error" as const } : {}),
    commits: changes.reduce((n, c) => n + c.commits, 0), ...(diffstat ? { diffstat } : {}),
    summary: [...lines, ...(applied ? [applied] : []), result.summary].join("\n").slice(0, 4000).toWellFormed() });
}
