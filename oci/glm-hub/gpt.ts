// GPT を codex exec で動かす。本文は引数やログに出さず標準入力で渡す。
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Config } from "./lib.ts";
import { wipe } from "./place.ts";
import { caches, hidden, permissions } from "./sandbox.ts";
import type { Model } from "./work.ts";

/** Codex に承認なしで使わせる受け手の道具 (tools.ts の全部)。 */
export const TOOLS = ["amas_read", "amas_search", "open_repository", "recent_repositories", "mcp_usage_watch", "harness_review", "graph_read", "graph_edit", "skill_read", "save_progress"];
// この受け手の制限。スキルではなく、動かす場所の決まりなのでここに置く。
const RULES = "作業は専用フォルダ内のみ。ネットワークは、依存をロックファイルのとおりに入れることと、公開の資料を読むことにだけ使う。コードやデータを外へ送らない。";

const TEMP = path.join(tmpdir(), "gpt-hub-");

export async function gpt(cfg: Config): Promise<Model> {
  // 前の常駐が片付けられなかった一時フォルダ。作業は 1 件ずつなので、起きた時点で使っているものは無い。
  for (const name of await readdir(tmpdir())) if (name.startsWith("gpt-hub-")) await wipe(path.join(tmpdir(), name)).catch(() => {});
  return (job) => codex(cfg, job);
}

const codex = async (cfg: Config, { task, dir, prompt, signal, timeoutMs }: Parameters<Model>[0]): ReturnType<Model> => {
  const temp = await mkdtemp(TEMP), answer = temp + "/answer";
  const timeout = AbortSignal.timeout(timeoutMs);
  // 道具のプロセスに要る分だけを渡す (本文は渡さない)。
  const { taskId, requestId, stage, kind, checks, outcomes, capabilities, tools, progress } = task;
  const options = JSON.stringify({ cfg, task: { taskId, requestId, stage, kind, checks, outcomes, capabilities, tools, progress: { artifacts: progress?.artifacts } } });
  try {
    const limits = permissions(await hidden(homedir()));
    let error: string | undefined;
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn("codex", [
        "exec", "--json", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check",
        "-c", "mcp_servers.amas.command=" + JSON.stringify(process.execPath),
        "-c", "mcp_servers.amas.args=" + JSON.stringify([fileURLToPath(new URL("./tools.ts", import.meta.url)), options]),
        "-c", "mcp_servers.amas.required=true",
        ...TOOLS.flatMap((t) => ["-c", `mcp_servers.amas.tools.${t}.approval_mode="approve"`]),
        "--disable", "multi_agent",
        ...limits, "-c", 'approval_policy="never"', "-o", answer, "-",
      ], { cwd: dir, env: { ...process.env, ...caches(temp) }, stdio: ["pipe", "pipe", "ignore"], signal: AbortSignal.any([signal, timeout]), killSignal: "SIGKILL" });
      child.on("error", (e) => { if (e.name !== "AbortError") reject(e); });
      child.on("close", resolve);
      child.stdin.on("error", () => {});
      // 出力には作業の中身が入るので、失敗の理由のほかは残さない。
      createInterface({ input: child.stdout }).on("line", (line) => {
        try {
          const e = JSON.parse(line) as { type?: string; message?: string; error?: { message?: string } };
          if (e.type === "turn.failed" || e.type === "error") error = e.error?.message ?? e.message ?? "turn failed";
          else if (e.type === "turn.completed") error = undefined;
        } catch { /* JSON でない行 */ }
      });
      child.stdin.end(`${RULES}\n\n${prompt}`);
    });
    const text = (await readFile(answer, "utf8").catch(() => "")).trim();
    if (timeout.aborted) return { text, timedOut: true };
    if (error || code || !text) return { text, error: error ?? `Codex の回答を取得できなかった (終了コード ${code})` };
    return { text };
  } finally {
    await wipe(temp).catch(() => {});
  }
};
