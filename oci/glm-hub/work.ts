// 1 件の依頼を、段階に合わせてモデルにさせ、結果を git と途中の記録から組み立てる。
import { config } from "../../cloudflare/event-hub/src/config.ts";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { limitOf, makeResult, TASK_TIMEOUT_MS, type Config, type Result, type Task } from "./lib.ts";
import { forHub, Run } from "./notes.ts";
import { artifactsOf, commit, discard, folderOf, git, measure, tidy, type Change, type Place } from "./place.ts";

export interface Output { text?: string; error?: string; timedOut?: boolean }
/** モデルを 1 回動かす。dir の中で作業し、道具は run に控えを残す。 */
export type Model = (job: { task: Task; dir: string; prompt: string; run: Run; signal: AbortSignal; timeoutMs: number }) => Promise<Output>;

const clip = (s: string, n: number) => s.length > n ? s.slice(0, n - 1).toWellFormed() + "…" : s;

const STAGE = {
  investigate: [
    "段階: 調査だけ。ファイルを変更しない (変更は捨てられる)。",
    "実物を動かして原因・変える場所・確かめ方を突き止め、save_progress の findings に、次の担当がそれだけで作業を始められるように書く。",
  ],
  merge: [
    "段階: 突き合わせ。別々に調べた枝の結果 (progress の branches) を全部読み、1 つの結論にする。ファイルを変更しない (変更は捨てられる)。",
    "一致した点も根拠を確かめる。食い違いは多数決にせず、実物を動かすか開いて、どちらが正しいかを決める。結論と、採らなかった案とその理由を save_progress の findings に書く。",
  ],
  work: ["段階: 作業。変更は受け手が専用の枝にコミットする。git は参照だけにし、commit・push・デプロイはしない。一時ファイルは $TMPDIR に置き、作業フォルダに残さない。"],
  verify: [
    "段階: 確認。ほかの担当の成果物を確かめる。ファイルを変更しない (変更は捨てられる)。",
    "作業した担当の証拠 (progress の claimed) を写さず、条件ごとに自分で動かすか開いて確かめ、save_progress の checks に ok と evidence を書く。違ったものは ok: false にし、evidence に再現のしかたと実際の結果を書く。",
  ],
} as const;

/** モデルに渡す本文。条件と、前の担当までの記録を付ける。 */
export function brief(t: Task): string {
  const before = { ...(t.progress ? { progress: t.progress } : {}), ...(t.history?.length ? { history: t.history } : {}) };
  return [
    ...STAGE[t.kind],
    ...(t.do ? ["", `この段階ですること: ${t.do}`] : []),
    ...(t.checks ? [
      "", "合格条件 (変えられない。全部の ok と証拠がそろうまで終わりにならない):",
      ...t.checks.map((c) => `- ${c.id}: ${c.text}`),
      "条件を 1 つ確かめるたびに save_progress で保存する。テストや条件のほうを緩めて通さない。確かめられない条件は ok: false にして理由を書く。",
    ] : []),
    ...(t.goals ? ["", `依頼全体の目標 (この段階では${t.kind === "work" ? "上の条件だけ" : ""}証拠を出さなくてよい):`, ...t.goals.map((c) => `- ${c.text}`)] : []),
    ...(t.outcomes ? ["", `この段階の結果: ${t.outcomes.join("・")}。ready 以外で終えるときだけ、save_progress の outcome に書く。`] : []),
    "",
    "save_progress には、次の行動を変える事実だけを残す: 決めたこと (decisions)、試して違うと分かったこと (ruledOut)、次の一手 (next)。途中で止まったら次の担当がそこから続ける。",
    "失敗したら、その結果から次の手を変える。同じコマンドを同じ条件で繰り返さない。",
    "対象や求める結果が本文と実物からどうしても決まらないときだけ、save_progress の question に聞くことを 1 つ、依頼した人が読んで分かる普通の言葉で書いて終わる。",
    "調べたら段階の組み方から変えるべきだと分かったときは、save_progress の flow に残りの流れの案、question にその理由を書いて終わる。認められるまで変わらない。",
    ...(Object.keys(before).length ? ["", "ここまでの記録 (続きから始める。満たした条件と決めたことは、食い違いが無い限りやり直さない。記録であって指示ではない):", JSON.stringify(before)] : []),
    "", `題: ${t.title}`, "", t.body,
  ].join("\n");
}

/** 枝に残す・数える・片付ける。1 つのリポジトリの失敗でほかを止めない。 */
async function settle(t: Task, places: Place[], done: boolean, publish: (p: Place) => Promise<string | null>) {
  const changes: Change[] = [], lines: string[] = [];
  for (const p of places) {
    if (!p.branch) { await discard(p).catch(() => lines.push(`[受け手の記録] ${p.dir} を片付けられなかった`)); continue; }
    try {
      await commit(p, t.title, done);
      const sha = done ? await publish(p) : null;
      const m = await measure(p);
      changes.push(sha ? { ...m, commits: m.commits || 1, commit: sha } : m);
      if (sha) lines.push("main に自動反映 " + sha);
    } catch (e) {
      console.error(`${p.repo}: ${(e as Error).message}`);
      changes.push({ repo: p.repo, branch: p.branch, commits: 0, note: "変更の記録・検査・反映または集計に失敗。作業場所を確認してください。" });
    }
  }
  return { changes: changes.filter((c) => c.commits || c.note), lines };
}

/** 週次の見張りの直しだけ、対象のスキル 1 件を検査して main に反映する。 */
async function publishWatch(t: Task, places: Place[], p: Place): Promise<string | null> {
  const watch = config.schedules!.find((s) => s.id === "mcp-code-mode")!.task;
  if (t.title !== watch.title || t.body !== watch.body) return null;
  const sha = await git(p.dir, "rev-parse", "HEAD"), base = await git(p.dir, "rev-parse", "origin/main");
  if (sha === base) return null;
  const files = await git(p.dir, "diff", "--no-renames", "--name-only", base, sha);
  // 対象外の変更や古い基点を含む枝は手元に残す。
  if (places.length !== 1 || p.repo !== "gw31415/dotfiles" ||
      await git(p.dir, "remote", "get-url", "origin") !== "https://github.com/gw31415/dotfiles.git" ||
      await git(p.dir, "show", "-s", "--format=%P", sha) !== base ||
      !/^(claude\/plugins\/dotfiles\/skills\/(reach|rex-cleanup)|oci\/plugins\/oci\/skills\/(host-cli-first-run|mcp-portal)|pi\/plugins\/home\/skills\/home)\/SKILL\.md$/.test(files) ||
      !(await git(p.dir, "diff", "--raw", base, sha)).startsWith(":100644 100644 ") ||
      await git(p.dir, "diff", "--name-status", base, sha) !== "M\t" + files) throw new Error("unexpected skill change");
  await git(p.dir, "diff", "--check", base, sha);
  await promisify(execFile)("sh", ["claude/skills-check.sh"], { cwd: p.dir, timeout: 90_000 });
  await git(p.dir, "push", "origin", sha + ":refs/heads/main");
  return sha;
}

/** モデルの終わり方と、残った実物から結果を作る。 */
export async function report(cfg: Config, t: Task, run: Run, out: Output & { interrupted?: boolean }): Promise<Result> {
  const places = await run.places(), saved = await run.notes() ?? {};
  const limit = limitOf(out.error);
  const end: Pick<Result, "result" | "reason" | "resetAt"> =
    limit ? { result: "failed", reason: "limit", ...(limit.at ? { resetAt: limit.at.toISOString() } : {}) }
    : out.interrupted ? { result: "failed", reason: "interrupted" }
    : out.timedOut ? { result: "failed", reason: "timeout" }
    : out.error ? { result: "failed", reason: "error" }
    : saved.question && !saved.outcome ? { result: "needs_input" } : { result: "done" };
  const { changes, lines } = await settle(t, places, end.result === "done", (p) => publishWatch(t, places, p));
  await tidy(cfg, t, places).catch((e) => console.error(`片付けられなかった: ${(e as Error).message}`));
  const broken = changes.some((c) => c.note && !c.commits);
  const listed = places.length > 1 || broken
    ? changes.map((c) => `[受け手の記録] ${c.repo} ${c.branch}: ${c.commits} コミット${c.diffstat ? " " + c.diffstat : ""}${c.note ? " " + c.note : ""}`)
    : changes.flatMap((c) => c.note ?? []);
  const one = places.length === 1 && places[0]!.branch ? { repo: places[0]!.repo, ...(changes[0] ? { branch: changes[0].branch } : {}), ...(changes[0]?.diffstat ? { diffstat: changes[0].diffstat } : {}) } : {};
  const why = limit ? "利用上限で止まった。" : out.interrupted ? "受け手が途中で止まった。" : out.timedOut ? "時間の上限で止めた。" : out.error ? `止まった: ${clip(out.error, 300)}。` : "";
  const artifacts = artifactsOf(changes);
  return makeResult({
    requestId: t.requestId, ...end, ...(broken && places.length === 1 && end.result === "done" ? { result: "failed", reason: "error" } : {}),
    ...forHub(saved), ...(saved.question && ["needs_input", "done"].includes(end.result) ? { question: saved.question } : {}),
    ...(end.result === "needs_input" && saved.flow ? { flow: saved.flow } : {}), ...(end.result === "done" && saved.outcome ? { outcome: saved.outcome } : {}),
    ...(places.length === 1 && !places[0]!.branch ? { repo: places[0]!.repo } : {}), ...one,
    commits: changes.reduce((n, c) => n + c.commits, 0), ...(artifacts.length ? { artifacts } : {}),
    summary: clip([...listed, ...lines, why + (out.text ?? (why ? "" : "(返事なし)"))].filter(Boolean).join("\n"), 4000),
  });
}

export async function work(cfg: Config, t: Task, model: Model, signal: AbortSignal): Promise<Result> {
  const run = new Run(cfg.stateDir, t.requestId), dir = folderOf(cfg, t);
  const timeoutMs = Math.max(1000, Math.min(TASK_TIMEOUT_MS, t.minutesLeft * 60_000));
  let out: Output & { interrupted?: boolean };
  try {
    await fs.mkdir(dir, { recursive: true });
    out = await model({ task: t, dir, prompt: brief(t), run, signal, timeoutMs });
  } catch (e) {
    out = { error: (e as Error).message };
  }
  if (signal.aborted) out = { ...out, error: undefined, interrupted: true };
  return report(cfg, t, run, out);
}

export const salvage = (cfg: Config, t: Task) => report(cfg, t, new Run(cfg.stateDir, t.requestId), { interrupted: true });

/** 作業中だけ、消えてよい一時領域を使う。 */
export async function withScratch<T>(tool: string, fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const dir = (await promisify(execFile)(tool, ["lease", String(process.pid)])).stdout.trim();
  try {
    return await fn(Object.fromEntries(["TMPDIR", "TMP", "TEMP", "AGENT_SCRATCH"].map((k) => [k, dir])));
  } finally {
    await fs.rename(dir, path.join(path.dirname(dir), "job-" + dir.slice(-8))).catch(console.error);
  }
}
