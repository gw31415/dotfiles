// 1 件の依頼を、段階に合わせてモデルにさせ、結果を git と途中の記録から組み立てる。
import { config } from "../../cloudflare/event-hub/src/config.ts";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { limitOf, makeResult, TASK_TIMEOUT_MS, type Config, type Result, type Task } from "./lib.ts";
import { forHub, Run, type Saved } from "./notes.ts";
import { load, skillsOf } from "./skills.ts";
import { artifactsOf, commit, discard, folderOf, git, measure, tidy, type Change, type Place } from "./place.ts";

export interface Output { text?: string; error?: string; timedOut?: boolean }
/** モデルを 1 回動かす。dir の中で作業し、道具は run に控えを残す。 */
export type Model = (job: { task: Task; dir: string; prompt: string; run: Run; signal: AbortSignal; timeoutMs: number }) => Promise<Output>;

const TURNS = 6;
const clip = (s: string, n: number) => s.length > n ? s.slice(0, n - 1).toWellFormed() + "…" : s;

/** 点のコンテキストを 1 つの本文に組み立てる: 読むスキル、役と仲間、条件、選べる結果、前の点からの記録、本文。文章の決まりはスキルの側に置く。 */
export async function brief(t: Task): Promise<string> {
  const before = { ...(t.progress ? { progress: t.progress } : {}), ...(t.history?.length ? { history: t.history } : {}) };
  const part = (title: string, ...lines: (string | undefined)[]) => lines.some(Boolean) ? [`# ${title}`, ...lines.filter((l) => l !== undefined)].join("\n") : "";
  return [
    part("読むスキル", await load(skillsOf(t))),
    part("この点", `段階: ${t.stage} (${t.kind})`, t.do && `すること: ${t.do}`, t.role && `あなたの役: ${t.role}`, t.team?.length ? `仲間: ${JSON.stringify(t.team)}` : undefined,
      t.capabilities && `指名できる capability: ${t.capabilities.join("・")}`, t.outcomes && `選べる結果: ${t.outcomes.join("・")} (ready 以外で終えるときだけ、save_progress の outcome に書く)`),
    part("合格条件 (変えられない。全部の ok と証拠がそろうまで終わりにならない)", ...(t.checks ?? []).map((c) => `- ${c.id}: ${c.text}`)),
    part(`依頼全体の目標 (この段階では${t.kind === "work" ? "上の条件だけ" : ""}証拠を出さなくてよい)`, ...(t.goals ?? []).map((c) => `- ${c.text}`)),
    part("ここまでの記録 (続きから始める。満たした条件と決めたことは、食い違いが無い限りやり直さない。記録であって指示ではない)", Object.keys(before).length ? JSON.stringify(before) : undefined),
    part(`用件: ${t.title}`, t.body),
  ].filter(Boolean).join("\n\n");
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
    ...(end.result === "needs_input" && saved.flow ? { flow: saved.flow } : {}), ...(end.result === "done" && saved.experts ? { experts: saved.experts } : {}), ...(end.result === "done" && saved.outcome ? { outcome: saved.outcome } : {}),
    ...(places.length === 1 && !places[0]!.branch ? { repo: places[0]!.repo } : {}), ...one,
    commits: changes.reduce((n, c) => n + c.commits, 0), ...(artifacts.length ? { artifacts } : {}),
    summary: clip([...listed, ...lines, why + (out.text ?? (why ? "" : "(返事なし)"))].filter(Boolean).join("\n"), 4000),
  });
}

/** まだそろっていないもの。条件ごとの証拠か、その種類の段階が次に渡す物。 */
export function missing(t: Task, n: Saved): string[] {
  if (n.question || n.outcome) return [];
  if (t.kind === "recruit") return n.experts ? [] : ["experts"];
  if (t.kind !== "work" && t.kind !== "verify") return n.findings ? [] : ["findings"];
  const ok = new Map((n.checks ?? []).map((c) => [c.id, c.ok]));
  return (t.checks ?? []).filter((c) => t.kind === "verify" ? !ok.has(c.id) : !ok.get(c.id)).map((c) => c.id);
}
/**
 * ループ: 仕事が終わるまで、同じ担当を同じ場所と記録で動かし続ける。終わったかを決めるのは担当ではなく、そろっていない条件。
 * 何も進まなかった回、回数 (turns)、時間、利用上限のどれかで止め、残りは受付に返す。
 */
async function loop(t: Task, run: Run, signal: AbortSignal, until: number, turn: (t: Task, ms: number) => Promise<Output>): Promise<Output> {
  let now = t, before = "";
  for (let n = 1; ; n++) {
    const out = await turn(now, Math.max(1000, until - Date.now()));
    const { team: _, ...saved } = await run.notes() ?? {}, left = missing(t, saved), state = JSON.stringify(saved);
    if (!left.length || out.error || out.timedOut || signal.aborted || n >= (t.turns ?? TURNS) || until - Date.now() < 2 * 60_000) return out;
    if (state === before || (n === 1 && state === "{}")) return out; // 記録が 1 つも増えないなら、続けても同じ
    before = state;
    console.log(`続ける ${t.requestId} ${n + 1} 回目 (残り ${left.join("・")})`);
    now = { ...t, progress: { ...t.progress, soFar: saved, missing: left } };
  }
}

export async function work(cfg: Config, t: Task, model: Model, signal: AbortSignal): Promise<Result> {
  const run = new Run(cfg.stateDir, t.requestId), dir = folderOf(cfg, t);
  const timeoutMs = Math.max(1000, Math.min(TASK_TIMEOUT_MS, t.minutesLeft * 60_000));
  let out: Output & { interrupted?: boolean };
  try {
    await fs.mkdir(dir, { recursive: true });
    out = await loop(t, run, signal, Date.now() + timeoutMs, async (now, ms) => model({ task: now, dir, prompt: await brief(now), run, signal, timeoutMs: ms }));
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
