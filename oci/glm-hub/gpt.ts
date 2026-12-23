import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { caches, hidden, permissions } from "./sandbox.ts";
import { guidance } from "./tools.ts";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import { measure, type Config, type Place, type Result, type Task } from "./lib.ts";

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
    return { requestId, result: "done", summary, finishedAt: new Date().toISOString() };
  } catch (e) {
    const timeout = (e as { killed?: boolean }).killed;
    return { requestId, result: "failed", reason: timeout ? "timeout" : "error",
      summary: timeout ? "3時間でタイムアウト" : "Codex の回答を取得できませんでした。", finishedAt: new Date().toISOString() };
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
    return { ...base, result: "failed", reason: "error", summary: "作業場所を確認できませんでした", finishedAt: new Date().toISOString() };
  }
  return record(t, result, opened);
}

/** 開いたリポジトリごとに変更を専用の枝へコミットし、数えて返事に付ける。1 つの失敗でほかを止めない。 */
export async function record(t: Task, result: Result, opened: { repo: string; place: Place }[]): Promise<Result> {
  const base = { requestId: t.requestId };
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
      }
      const m = await measure(place);
      if (m.commits || m.note) changes.push({ repo, branch, ...m });
    } catch {
      changes.push({ repo, branch, commits: 0, note: "変更の記録または集計に失敗。作業場所を確認してください。" });
    }
  }
  const broken = changes.some((c) => c.note && !c.commits);
  const lines = opened.length > 1 || broken
    ? changes.map((c) => `[受け手の記録] ${c.repo} ${c.branch}: ${c.commits} コミット${c.diffstat ? " " + c.diffstat : ""}${c.note ? " " + c.note : ""}`)
    : changes.flatMap((c) => c.note ?? []);
  const one = opened.length === 1 ? { repo: opened[0]!.repo, ...(changes[0] ? { branch: changes[0].branch } : {}) } : {};
  const diffstat = opened.length === 1 ? changes[0]?.diffstat : undefined;
  return { ...result, ...base, ...one, ...(broken && opened.length === 1 ? { result: "failed" as const, reason: "error" as const } : {}),
    commits: changes.reduce((n, c) => n + c.commits, 0), ...(diffstat ? { diffstat } : {}),
    summary: [...lines, result.summary].join("\n").slice(0, 4000).toWellFormed(), finishedAt: new Date().toISOString() };
}
