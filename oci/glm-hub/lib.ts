// GLM の受け手 (OCI の常駐、config.oci.toml の glm-hub)。
//
// MCP Events のハブ (cloudflare/event-hub) から glm.task.requested を受け、この常駐の中に組み込んだ pi
// (@earendil-works/pi-coding-agent の SDK) で 1 件ずつ GLM (Z.AI Coding Plan) に作業させ、glm.task.finished を返す。
//
// - 入口は作らない (Ama、12/16)。127.0.0.1:8830 で TCP を待ち、ハブが依頼のあるあいだだけ Tunnel tailnet-relay
//   (Workers VPC) を通ってつないでくる。やり取りは 1 行 1 つの JSON (cloudflare/event-hub/hub/socket.ts の先頭)。
//   返事は終わったその場で同じ接続に流し、ハブの ack が来るまで、つながるたびに送り直す。見回り (ポーリング) はしない。
// - モデルが open_repository を呼ぶと <GLM_HUB_REPOS>/<owner>/<name> に新しい枝 glm/<requestId の頭> の worktree を作って作業させる。
//   結果の commits と diffstat は受け手が git で数える (GLM の「全部直した」はそのまま信じない)。
// - Z.AI の上限で止まったら failed (reason limit、resetAt) を返し、やり直さない。途中で常駐が止まった依頼も
//   走らせ直さず failed を返す (同じ作業を 2 回しない)。
// - pi には権限の仕組みが無いので、組み込みの拡張で危ない shell (強制 push・既定の枝への push・マージ・デプロイ・sudo など)
//   と作業フォルダの外への書き込みを止める。これは誤りを減らす柵で、境界ではない (同じ OS のユーザーで動く)。
//
// 個人の値はコードに持たない。待ち受けなどは環境変数 (config.oci.toml の unit)、Z.AI の鍵は ~/.config/glm-hub/secrets.json
// ({"zaiApiKey": "…"}、0600、Ama が手で置く)。状態は ~/.local/state/glm-hub/。
import { createServer, type Socket } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createAgentSession, DefaultResourceLoader, isToolCallEventType, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);

const TASK_TIMEOUT_MS = 3 * 3_600_000;
/** ハブが切れたと見なさないよう、この間隔で ping を送る (ハブの HEARTBEAT_MS と同じ)。 */
export const HEARTBEAT_MS = 20_000;
const MAX_LINE = 256 << 10;
const KEEP_DONE_MS = 30 * 24 * 3_600_000;

export interface Config {
  target: "glm" | "gpt";
  host: string; port: number;
  repos: string; // <根>/<owner>/<name>
  provider: string; model: string; // pi の provider と model (zai / glm-5.4)
  stateDir: string; workDir: string; secretsFile: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const target = env.GPT_HUB === "1" ? "gpt" : "glm";
  if (target === "gpt") return {
    target, host: "127.0.0.1", port: 8831, provider: "codex", model: "default",
    stateDir: env.HOME + "/.local/state/gpt-hub",
    repos: env.HOME + "/ghq/github.com", workDir: env.HOME + "/work/gpt-hub", secretsFile: "",
  };
  const home = os.homedir();
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${k} が要る`);
    return v;
  };
  const [host, port] = need("GLM_HUB_LISTEN").split(":");
  const [provider, ...rest] = need("GLM_HUB_MODEL").split("/");
  return {
    target, host: host!, port: Number(port),
    repos: need("GLM_HUB_REPOS"), provider: provider!, model: rest.join("/"),
    stateDir: env.GLM_HUB_STATE ?? path.join(home, ".local/state/glm-hub"),
    workDir: env.GLM_HUB_WORK ?? path.join(home, "work/glm-hub"),
    secretsFile: env.GLM_HUB_SECRETS ?? path.join(home, ".config/glm-hub/secrets.json"),
  };
}

export function receiver({ target, provider, model }: Config) {
  return {
    EVENT: target + ".task.requested",
    RESULT: target + ".task.finished",
    branchPrefix: target + "/",
    model: provider + "/" + model,
    capabilities: ["general", "oci-git", target],
  };
}

export interface Secrets { zaiApiKey: string }

// ---- 依頼と結果 ----

export interface Task { requestId: string; title: string; body: string; repo?: string; receivedAt: string; started?: boolean; result?: Result }
export interface Result {
  requestId: string; result: "done" | "failed"; reason?: "limit" | "timeout" | "error"; resetAt?: string;
  summary: string; repo?: string; branch?: string; commits?: number; diffstat?: string; finishedAt: string;
}

export function makeResult(fields: Omit<Result, "finishedAt">, now = new Date()): Result {
  return { ...fields, finishedAt: now.toISOString() };
}

const REQ = /^req_[0-9a-f]{8,64}$/;
const REPO = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;

/** ハブから届いた data を確かめて依頼にする。合わなければ null。 */
export function toTask(data: unknown, now: Date): Task | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (typeof d.requestId !== "string" || !REQ.test(d.requestId)) return null;
  if (typeof d.title !== "string" || !d.title || d.title.length > 80) return null;
  if (typeof d.body !== "string" || !d.body || d.body.length > 4000) return null;
  if (d.repo !== undefined) return null;
  return { requestId: d.requestId, title: d.title, body: d.body, receivedAt: now.toISOString() };
}

/** Z.AI の上限の文面から戻る時刻を読む。文面の時刻は UTC+8。上限でなければ null、時刻が無ければ { at: undefined }。 */
export function limitOf(message: string | undefined): { at?: Date } | null {
  if (!message || !/usage limit|limit reached|rate limit|1308|1310/i.test(message)) return null;
  const m = /reset at (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)/i.exec(message);
  if (!m) return {};
  const at = new Date(`${m[1]}T${m[2]}+08:00`);
  return Number.isNaN(at.getTime()) ? {} : { at };
}

export function jst(d: Date): string {
  return new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(5, 16).replace("T", " ").replace("-", "/");
}

// ---- 柵 (pi の拡張) ----

const SHELL_DENY: [RegExp, string][] = [
  [/\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*(\s--force\b|\s--force-with-lease\b|\s-f\b|\s\+|\s--delete\b|\s-d\b|\s--mirror\b|\s:\S|[\s:](main|master|HEAD)(\s|$))/, "強制 push・既定の枝への push・枝の削除"],
  [/\bgh\s+(pr\s+merge|repo\s+(delete|edit|rename|archive)|release|secret|auth|api)\b/, "マージ・repo の設定・リリース・秘密・gh api"],
  [/(^|[;&|(`]|\$\()\s*(sudo|su|systemctl|loginctl|crontab|rex|claude|opencode|codex|ssh|scp|wrangler|cf|cloudflared|tailscale)(\s|$)/, "マシンや外のサービスを動かすコマンド"],
  [/\bnpx\s+(cf|wrangler)\b|\bnpm\s+(run\s+deploy|publish)\b|\bmise\s+run\b|\bgit\s+config\s+--global\b/, "デプロイ・公開・全体の設定"],
  [/\.config\/amas-hub|\.config\/glm-hub|\.local\/state\/glm-hub|\.ssh\/|\.config\/gh\/|auth\.json|service\.json|\.env\b/, "秘密の置き場所"],
];

/** shell のコマンドを止めるなら理由を返す。 */
export function shellBlock(command: string): string | null {
  for (const [re, why] of SHELL_DENY) if (re.test(command)) return why;
  return null;
}

/** 作業フォルダの外を指すなら true。 */
export function outside(dir: string, p: string): boolean {
  const abs = path.resolve(dir, p.replace(/^~(?=\/|$)/, os.homedir()));
  const rel = path.relative(dir, abs);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function guard(dir: string) {
  return {
    name: "glm-hub-guard",
    factory: (pi: ExtensionAPI) => {
      pi.on("tool_call", async (event) => {
        if (isToolCallEventType("bash", event)) {
          const why = shellBlock(event.input.command);
          if (why) return { block: true, reason: `この作業では使えない (${why})` };
        }
        if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
          if (outside(dir, event.input.path)) return { block: true, reason: "作業フォルダの外は書き換えない" };
        }
        if (isToolCallEventType("read", event) && shellBlock(event.input.path)) return { block: true, reason: "秘密の置き場所は読まない" };
        return undefined;
      });
    },
  };
}

// ---- 状態 ----

async function writeJson(file: string, v: unknown) {
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(v, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(tmp, file);
}
async function readJson<T>(file: string): Promise<T | null> {
  try { return JSON.parse(await fs.readFile(file, "utf8")) as T; } catch { return null; }
}

export class Store {
  readonly dir: string;
  constructor(dir: string) { this.dir = dir; }
  q(id: string) { return path.join(this.dir, "queue", `${id}.json`); }
  d(id: string) { return path.join(this.dir, "done", `${id}.json`); }
  async init() {
    for (const sub of ["queue", "done", "sessions", "pi"]) await fs.mkdir(path.join(this.dir, sub), { recursive: true, mode: 0o700 });
  }
  /** 終えて ack まで済んだ依頼。 */
  async done(id: string): Promise<Task | null> { return readJson<Task>(this.d(id)); }
  /** 初めての依頼なら置いて true。 */
  async add(t: Task): Promise<boolean> {
    if (existsSync(this.q(t.requestId)) || existsSync(this.d(t.requestId))) return false;
    await writeJson(this.q(t.requestId), t);
    return true;
  }
  async save(t: Task) { await writeJson(this.q(t.requestId), t); }
  async finish(t: Task) {
    await writeJson(this.d(t.requestId), t);
    await fs.rm(this.q(t.requestId), { force: true });
  }
  async queued(): Promise<Task[]> {
    const names = (await fs.readdir(path.join(this.dir, "queue"))).filter((n) => n.endsWith(".json"));
    const tasks = (await Promise.all(names.map((n) => readJson<Task>(path.join(this.dir, "queue", n))))).filter((t): t is Task => !!t);
    return tasks.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  }
  async prune(now: number) {
    for (const n of await fs.readdir(path.join(this.dir, "done"))) {
      const f = path.join(this.dir, "done", n);
      if (now - (await fs.stat(f)).mtimeMs > KEEP_DONE_MS) await fs.rm(f, { force: true });
    }
  }
}

// ---- 作業 ----

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 16 << 20 });
  return stdout.trim();
}

export interface Place { dir: string; repoDir?: string; branch?: string }

export interface Pushed { nameWithOwner: string; pushedAt: string }
/** since より後に push のあったものを、古い順に。 */
export function pushedSince(repos: Pushed[], since: number): Pushed[] {
  return repos.filter((r) => Date.parse(r.pushedAt) > since).sort((a, b) => a.pushedAt.localeCompare(b.pushedAt));
}
/**
 * gh のログインの持ち主のリポジトリ (フォークと archived は除く) のうち、直近 hours 時間に push のあったもの。
 * contributors は GitHub のログイン (bot は除く。取れなければ null)。コミットの名義は同じ人でも揺れるので使わない。
 */
export async function recentRepos(hours: number, now = Date.now()): Promise<(Pushed & { contributors: string[] | null })[]> {
  if (!Number.isFinite(hours) || hours <= 0 || hours > 31 * 24) throw new Error("hours は 1 から 744 まで");
  const { stdout } = await run("gh", ["repo", "list", "--source", "--no-archived", "--limit", "1000", "--json", "nameWithOwner,pushedAt"], { maxBuffer: 16 << 20 });
  return Promise.all(pushedSince(JSON.parse(stdout) as Pushed[], now - hours * 3_600_000).map(async (r) => {
    const contributors = await run("gh", ["api", `repos/${r.nameWithOwner}/contributors?per_page=100`, "--jq", '[.[] | select(.type == "User") | .login]'])
      .then(({ stdout }) => JSON.parse(stdout) as string[]).catch(() => null);
    return { ...r, contributors };
  }));
}

export const branchOf = (cfg: Config, requestId: string) => receiver(cfg).branchPrefix + requestId.slice(4, 12);

export async function prepare(cfg: Config, t: Task): Promise<Place> {
  const dir = path.join(cfg.workDir, t.requestId, ...(t.repo ? t.repo.split("/") : []));
  await fs.mkdir(cfg.workDir, { recursive: true });
  if (!t.repo) {
    await fs.mkdir(dir, { recursive: true });
    return { dir };
  }
  if (typeof t.repo !== "string" || !REPO.test(t.repo) || t.repo.includes("..") || t.repo.split("/").some(x => x === "." || x.startsWith("-"))) throw new Error("invalid repo");
  await fs.mkdir(path.dirname(dir), { recursive: true });
  const repoDir = path.join(cfg.repos, ...t.repo.split("/"));
  if (!existsSync(repoDir)) {
    await fs.mkdir(path.dirname(repoDir), { recursive: true });
    await run("gh", ["repo", "clone", t.repo, repoDir], { maxBuffer: 16 << 20 });
  }
  await git(repoDir, "fetch", "--quiet", "origin");
  await git(repoDir, "remote", "set-head", "origin", "--auto");
  const branch = branchOf(cfg, t.requestId);
  await git(repoDir, "worktree", "add", "--quiet", "-b", branch, dir, "origin/HEAD");
  return { dir, repoDir, branch };
}

/** 実際の変更を数え、作業フォルダを片付ける。 */
export async function measure(p: Place): Promise<{ commits: number; diffstat?: string; note?: string }> {
  if (!p.repoDir || !p.branch) return { commits: 0 };
  const commits = Number(await git(p.repoDir, "rev-list", "--count", `origin/HEAD..${p.branch}`));
  const diffstat = commits ? (await git(p.repoDir, "diff", "--shortstat", `origin/HEAD...${p.branch}`)).slice(0, 200) : "";
  const dirty = await git(p.dir, "status", "--porcelain");
  if (dirty) return { commits, ...(diffstat ? { diffstat } : {}), note: `コミットしていない変更が残っている (${p.dir} に置いたまま)` };
  await git(p.repoDir, "worktree", "remove", p.dir);
  if (!commits) await git(p.repoDir, "branch", "-D", p.branch);
  return { commits, ...(diffstat ? { diffstat } : {}) };
}

function prompt(t: Task, p: Place): string {
  return [
    "これは Ama のイベントハブ経由で届いた作業の依頼です。",
    `作業フォルダ: ${p.dir}`,
    "- 作業はこのフォルダの中だけでする。ほかの場所のファイルは書き換えない。",
    ...(p.branch ? [
      `- 変更はこの枝 ${p.branch} にコミットする。同じ名前の枝への push はしてよい。`,
      "- 既定の枝への push・強制 push・枝の削除・マージ・リリース・デプロイはしない。",
    ] : []),
    "- 鍵・トークン・パスワードを読まない・書かない・出力しない。",
    "- 一度で終わらない大きさなら、できたところまでで止め、残りを書く。",
    "- 最後の返事に、したこと・できなかったこと・確かめていないことを日本語で短く書く。",
    "",
    `題: ${t.title}`,
    "",
    t.body,
  ].join("\n");
}

async function runPi(cfg: Config, sec: Secrets, t: Task, p: Place): Promise<{ text?: string; error?: string; timedOut: boolean }> {
  const piDir = path.join(cfg.stateDir, "pi");
  const runtime = await ModelRuntime.create({ authPath: path.join(piDir, "auth.json"), modelsPath: path.join(piDir, "models.json") });
  await runtime.setRuntimeApiKey(cfg.provider, sec.zaiApiKey);
  const model = runtime.getModel(cfg.provider, cfg.model);
  if (!model) throw new Error(`pi が ${cfg.provider}/${cfg.model} を知らない`);
  const settingsManager = SettingsManager.inMemory({
    defaultProjectTrust: "never",
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 2_000 },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: p.dir, agentDir: piDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [guard(p.dir)],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.create(p.dir, path.join(cfg.stateDir, "sessions"), { id: t.requestId });
  const { toolsFor, guidance } = await import("./tools.ts");
  const customTools = toolsFor(async repo => {
    if (p.branch) throw new Error("already opened");
    const place = await prepare(cfg, { ...t, repo });
    t.repo = repo;
    Object.assign(p, place);
    return place.dir;
  });
  const { session } = await createAgentSession({ customTools, cwd: p.dir, agentDir: piDir, modelRuntime: runtime, model, resourceLoader, sessionManager, settingsManager });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void session.abort(); }, TASK_TIMEOUT_MS);
  let thrown: string | undefined;
  try {
    await session.prompt(guidance + " 専用の枝で変更したらコミットする。push・デプロイはしない。\n" + prompt(t, p));
  } catch (e) {
    thrown = e instanceof Error ? e.message : String(e);
  } finally {
    clearTimeout(timer);
  }
  const last = [...session.messages].reverse().find((m) => (m as { role?: string }).role === "assistant") as
    { stopReason?: string; errorMessage?: string } | undefined;
  const text = session.getLastAssistantText();
  session.dispose();
  const error = thrown ?? (last?.stopReason === "error" || last?.stopReason === "aborted" ? last.errorMessage ?? last.stopReason : undefined);
  return { ...(text ? { text } : {}), ...(error ? { error } : {}), timedOut };
}

function clip(s: string, n: number) { return s.length > n ? s.slice(0, n - 1) + "…" : s; }

export async function work(cfg: Config, sec: Secrets, t: Task, now = () => new Date()): Promise<Result> {
  const base = { requestId: t.requestId, ...(t.repo ? { repo: t.repo } : {}) };
  let p: Place;
  try {
    p = await prepare(cfg, t);
  } catch (e) {
    return makeResult({ ...base, result: "failed", reason: "error", summary: clip(`作業場所を作れなかった: ${(e as Error).message}`, 1000) }, now());
  }
  let out: Awaited<ReturnType<typeof runPi>>;
  try {
    // Daemon.drain runs one task at a time. Restore the daemon environment before the next task.
    const tool = path.join(os.homedir(), ".config/mise/files/agent-space");
    const dir = (await run(tool, ["lease", String(process.pid)])).stdout.trim();
    const keys = ["TMPDIR", "TMP", "TEMP", "AGENT_SCRATCH"];
    const prev = keys.map(k => process.env[k]);
    try {
      for (const key of keys) process.env[key] = dir;
      out = await runPi(cfg, sec, t, p);
    } finally {
      keys.forEach((key, i) => {
        if (prev[i] === undefined) delete process.env[key];
        else process.env[key] = prev[i];
      });
      await fs.rename(dir, path.join(path.dirname(dir), "job-" + dir.slice(-8))).catch(console.error);
    }
  } catch (e) {
    out = { error: (e as Error).message, timedOut: false };
  }
  let m: Awaited<ReturnType<typeof measure>> = { commits: 0 };
  try { m = await measure(p); } catch (e) { m = { commits: 0, note: `変更を数えられなかった: ${(e as Error).message}` }; }
  const where = { ...base, ...(t.repo ? {repo: t.repo} : {}), ...(p.branch ? { branch: p.branch } : {}), commits: m.commits, ...(m.diffstat ? { diffstat: m.diffstat } : {}) };
  const tail = [m.note].filter(Boolean).join(" ");
  const limit = limitOf(out.error);
  if (limit) {
    const summary = `Z.AI の上限で止まった${limit.at ? ` (${jst(limit.at)} JST に戻る)` : ""}。${out.text ? `途中まで: ${out.text}` : ""} ${tail}`;
    return makeResult({ ...where, result: "failed", reason: "limit", ...(limit.at ? { resetAt: limit.at.toISOString() } : {}), summary: clip(summary.trim(), 1000) }, now());
  }
  if (out.timedOut) return makeResult({ ...where, result: "failed", reason: "timeout", summary: clip(`3 時間で終わらず止めた。${out.text ?? ""} ${tail}`.trim(), 1000) }, now());
  if (out.error) return makeResult({ ...where, result: "failed", reason: "error", summary: clip(`止まった: ${out.error}。${out.text ?? ""} ${tail}`.trim(), 1000) }, now());
  return makeResult({ ...where, result: "done", summary: clip(`${out.text || "(返事なし)"} ${tail}`.trim(), 1000) }, now());
}

// ---- 常駐 ----

export interface Deps {
  work: (t: Task) => Promise<Result>;
  /** 返事をつながっている接続に流す (ack はハブから別に来る)。 */
  deliver: (r: Result) => void;
  now: () => Date;
}

export type Reply = { type: "accepted"; requestId: string } | { type: "result"; name: string; data: Result };

export class Daemon {
  private running: Promise<void> | null = null;
  private again = false;
  readonly store: Store;
  readonly deps: Deps;
  readonly receiver: ReturnType<typeof receiver>;
  constructor(store: Store, deps: Deps, cfg: Config) {
    this.store = store;
    this.deps = deps;
    this.receiver = receiver(cfg);
  }

  /** ハブの依頼を 1 件受ける。初めてなら置いて動かす。終えた依頼の送り直しには返事を返し直す。 */
  async take(name: unknown, data: unknown): Promise<Reply[]> {
    if (name !== this.receiver.EVENT && name !== "tasks.claimed") return [];
    const t = toTask(data, this.deps.now());
    if (!t) return [];
    const done = await this.store.done(t.requestId);
    if (done?.result) return [{ type: "accepted", requestId: t.requestId }, { type: "result", name: this.receiver.RESULT, data: done.result }];
    if (await this.store.add(t)) {
      console.log(`受けた ${t.requestId} (${t.repo ?? "フォルダのみ"})`);
      void this.pump();
    }
    return [{ type: "accepted", requestId: t.requestId }];
  }

  /** ハブが返事を受け取った。 */
  async ack(requestId: unknown) {
    if (typeof requestId !== "string" || !REQ.test(requestId)) return;
    const t = (await this.store.queued()).find((x) => x.requestId === requestId && x.result);
    if (t) await this.store.finish(t);
  }

  /** ハブがまだ受け取っていない返事 (つながるたびに送り直す)。 */
  async unacked(): Promise<Result[]> {
    return (await this.store.queued()).filter((t) => t.result).map((t) => t.result!);
  }

  /** 走らせ直しはしない: 始めたまま結果の無い依頼は failed にする。 */
  async recover() {
    for (const t of await this.store.queued()) {
      if (t.started && !t.result) {
        t.result = makeResult({ requestId: t.requestId, result: "failed", reason: "error", ...(t.repo ? { repo: t.repo } : {}),
          summary: "受け手が作業の途中で止まった (走らせ直していない)。" }, this.deps.now());
        await this.store.save(t);
      }
    }
  }

  /** 溜まった依頼を 1 件ずつ片付ける。動いている間に呼ばれたら、終わった後にもう一度見る。 */
  pump(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.drain();
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async drain() {
    for (;;) {
      const next = (await this.store.queued()).find((x) => !x.result);
      if (!next) break;
      next.started = true;
      await this.store.save(next);
      console.log(`始めた ${next.requestId}`);
      const started = Date.now();
      next.result = await this.deps.work(next);
      console.log(`終えた ${next.requestId} ${next.result.result}${next.result.reason ? `/${next.result.reason}` : ""} ${Math.round((Date.now() - started) / 1000)}s`);
      await this.store.save(next);
      this.deps.deliver(next.result);
    }
  }
}

/** ハブとの 1 本の接続。1 行 1 つの JSON を読み、ping を送り続ける。 */
export function serveConnection(sock: Socket, daemon: Daemon, conns: Set<(m: unknown) => void>) {
  const write = (m: unknown) => { if (!sock.destroyed) sock.write(JSON.stringify(m) + "\n"); };
  conns.add(write);
  const beat = setInterval(() => {
    void daemon.store.queued().then(q=>write({type:"ping",active:q.filter(t=>!t.result).map(t=>t.requestId)})).catch(()=>sock.destroy())
  }, HEARTBEAT_MS);
  const end = () => { clearInterval(beat); conns.delete(write); };
  sock.on("close", end);
  sock.on("error", (e) => { console.error(`接続のエラー: ${e.message}`); });
  sock.setNoDelay(true);
  write({ type: "ping" });
  void daemon.unacked().then((rs) => { for (const r of rs) write({ type: "result", name: daemon.receiver.RESULT, data: r }); });
  let buf = "";
  let chain = Promise.resolve();
  sock.setEncoding("utf8");
  sock.on("data", (chunk: string) => {
    buf += chunk;
    if (buf.length > MAX_LINE) { console.error("長すぎる行が来たので切る"); sock.destroy(); return; }
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      chain = chain.then(async () => {
        let msg: { type?: unknown; name?: unknown; data?: unknown; requestId?: unknown };
        try { msg = JSON.parse(line) as typeof msg; } catch { return; }
        if(msg.type==="offer"){
          const busy=(await daemon.store.queued()).some(t=>!t.result)
          const { model, capabilities } = daemon.receiver;
          write({ type: "pull", model, capabilities: busy ? [] : capabilities });
        }
        else if (msg.type === "task") for (const r of await daemon.take(msg.name, msg.data)) write(r);
        else if (msg.type === "ack") await daemon.ack(msg.requestId);
      }).catch((e) => { console.error(`行を扱えなかった: ${(e as Error).message}`); });
    }
  });
}

export async function start(cfg: Config) {
  let runTask: Deps["work"];
  if (cfg.target === "gpt") {
    runTask = async t => (await import("./gpt.ts")).answer(t, cfg);
  } else {
    const sec = JSON.parse(await fs.readFile(cfg.secretsFile, "utf8")) as Secrets;
    if (!sec?.zaiApiKey) throw new Error(`${cfg.secretsFile} に zaiApiKey が要る`);
    runTask = t => work(cfg, sec, t);
  }
  const store = new Store(cfg.stateDir);
  await store.init();
  const conns = new Set<(m: unknown) => void>();
  const daemon = new Daemon(store, {
    work: runTask,
    deliver: (r) => {
      if (!conns.size) console.log(`返事 ${r.requestId} はハブがつないできたら送る`);
      for (const w of conns) w({ type: "result", name: daemon.receiver.RESULT, data: r });
    },
    now: () => new Date(),
  }, cfg);
  await daemon.recover();
  const server = createServer((sock) => serveConnection(sock, daemon, conns));
  await new Promise<void>((ok) => server.listen(cfg.port, cfg.host, ok));
  console.log(`待ち受け ${cfg.host}:${cfg.port}、モデル ${daemon.receiver.model}`);
  setInterval(() => { void store.prune(Date.now()); }, 3_600_000);
  void daemon.pump();
}
