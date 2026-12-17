import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Result, Task } from "./lib.ts";

// 質問は引数やログに出さず標準入力で渡し、最終回答だけを返す。
export async function answer(t: Task): Promise<Result> {
  const requestId = t.requestId;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(tmpdir() + "/gpt-hub-");
    const file = dir + "/answer";
    await new Promise<void>((resolve, reject) => {
      const child = execFile("codex", [
        "exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check",
        "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "multi_agent",
        "--sandbox", "read-only", "-c", 'approval_policy="never"', "-o", file, "-"
      ], { cwd: dir, timeout: 600_000, killSignal: "SIGKILL" }, err => err ? reject(err) : resolve());
      child.stdin!.on("error", reject);
      child.stdin!.end(["ツールを使わず、質問に3900文字以内で直接回答してください。", t.title, t.body].join("\n"));
    });
    const text = (await readFile(file, "utf8")).trim();
    if (!text) throw new Error("empty");
    const summary = text.length <= 4000 ? text : text.slice(0, 3999).toWellFormed() + "…";
    return { requestId, result: "done", summary, finishedAt: new Date().toISOString() };
  } catch (e) {
    const timeout = (e as { killed?: boolean }).killed;
    return { requestId, result: "failed", reason: timeout ? "timeout" : "error",
      summary: timeout ? "10分でタイムアウト" : "Codex の回答を取得できませんでした。", finishedAt: new Date().toISOString() };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
