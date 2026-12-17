import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { prepare, measure, type Config, type Result, type Task } from "./lib.ts";

// 質問は引数やログに出さず標準入力で渡し、最終回答だけを返す。
async function invoke(t: Task, workspace?: string): Promise<Result> {
  const requestId = t.requestId;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(tmpdir() + "/gpt-hub-");
    const file = dir + "/answer";
    await new Promise<void>((resolve, reject) => {
      const child = execFile("codex", [
        "exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check",
        ...(workspace ? [] : ["--disable", "shell_tool", "--disable", "unified_exec"]),
        "--disable", "multi_agent",
        "--sandbox", workspace ? "workspace-write" : "read-only", "-c", 'approval_policy="never"', "-o", file, "-"
      ], { cwd: workspace ?? dir, timeout: workspace ? 10_800_000 : 600_000, killSignal: "SIGKILL" }, err => err ? reject(err) : resolve());
      child.stdin!.on("error", reject);
      const instruction = workspace
        ? "現在の作業フォルダ内だけで依頼を実施し、テストする。秘密を扱わない。git 操作は参照のみ。コミットは受信側が行う。push・デプロイ禁止。結果と未確認事項を簡潔に報告する。"
        : "ツールを使わず、質問に3900文字以内で直接回答してください。";
      child.stdin!.end([instruction, t.title, t.body].join("\n"));
    });
    const text = (await readFile(file, "utf8")).trim();
    if (!text) throw new Error("empty");
    const summary = text.length <= 4000 ? text : text.slice(0, 3999).toWellFormed() + "…";
    return { requestId, result: "done", summary, finishedAt: new Date().toISOString() };
  } catch (e) {
    const timeout = (e as { killed?: boolean }).killed;
    return { requestId, result: "failed", reason: timeout ? "timeout" : "error",
      summary: timeout ? (workspace ? "3時間でタイムアウト" : "10分でタイムアウト") : "Codex の回答を取得できませんでした。", finishedAt: new Date().toISOString() };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

import { promisify } from "node:util";
const run = promisify(execFile);

export async function answer(t: Task, cfg: Config): Promise<Result> {
  if (!t.repo) return invoke(t);
  const base = { requestId: t.requestId, repo: t.repo };
  let place;
  try {
    place = await prepare(cfg, t);
  } catch {
    return { ...base, result: "failed", reason: "error", summary: "リポジトリ取得または worktree 作成に失敗", finishedAt: new Date().toISOString() };
  }
  const result = await invoke(t, place.dir);
  try {
    // Codex の sandbox では .git を保護したままにし、専用の枝にだけ記録する。
    const git = async (...args: string[]) => (await run("git", args, { cwd: place.dir })).stdout.trim();
    if (await git("branch", "--show-current") !== place.branch) throw new Error("branch changed");
    if (result.result === "done" && await git("status", "--porcelain")) {
      await git("add", "-A");
      await git("commit", "-m", t.title);
    }
    const { commits, diffstat, note } = await measure(place);
    const summary = [note, result.summary].filter(Boolean).join("\n").slice(0, 4000).toWellFormed();
    return { ...result, ...base, ...(commits || note ? { branch: place.branch } : {}),
      commits, ...(diffstat ? { diffstat } : {}), summary, finishedAt: new Date().toISOString() };
  } catch {
    return { ...base, branch: place.branch, result: "failed", reason: "error",
      summary: "変更の記録または集計に失敗。作業場所を確認してください。", finishedAt: new Date().toISOString() };
  }
}
