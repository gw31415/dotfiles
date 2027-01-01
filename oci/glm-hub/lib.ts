// GLM と GPT の受け手 (OCI の常駐、config.oci.toml の glm-hub・gpt-hub)。
//
// イベントハブ (cloudflare/event-hub) の共通の受付から作業を 1 件ずつ取り、GLM (pi を組み込む、glm.ts) か GPT (codex exec、gpt.ts) にさせて返す。
//
// - 入口は作らない (Ama、12/16)。127.0.0.1 で TCP を待ち、ハブが作業のあるあいだだけ Tunnel tailnet-relay (Workers VPC) を通って
//   つないでくる。やり取りは 1 行 1 つの JSON (cloudflare/event-hub/hub/socket.ts の先頭)。結果は ack が来るまで、つながるたびに送り直す。
// - 途中の記録 (通った条件・決めたこと・次の一手) はモデルが道具 save_progress で残し、20 秒ごとの ping と一緒にハブへ送る。
//   作業場所は依頼ごとに 1 つで、止まっても同じ場所・同じ枝から続ける (place.ts)。
// - 上限はここで守る: 残り時間が尽きる、ハブから stop が来る、ハブと 5 分つながらない (取得の期限が切れている)、のどれかで止める。
// - 途中で常駐が止まったら、変更を枝に残して interrupted を返す。続きから取り直すかはハブが決める。
//
// 個人の値はコードに持たない。Z.AI の鍵は ~/.config/glm-hub/secrets.json ({"zaiApiKey": "…"}、0600、Ama が手で置く)。
import type { Socket } from "node:net";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** 1 回の試行の上限。依頼の残り時間がこれより短ければ、そちら。 */
export const TASK_TIMEOUT_MS = 3 * 3_600_000;
/** ハブが切れたと見なさないよう、この間隔で ping を送る (ハブの HEARTBEAT_MS と同じ)。 */
export const HEARTBEAT_MS = 20_000;
/** ハブの取得の期限。これより長くつながらなければ、もう自分の作業ではない。 */
export const LEASE_MS = 5 * 60_000;
const MAX_LINE = 256 << 10;
const KEEP_DONE_MS = 30 * 24 * 3_600_000;

export interface Config {
  target: "glm" | "gpt" | "openai";
  host: string; port: number;
  repos: string; // <根>/<owner>/<name>
  provider: string; model: string; // pi の provider と model (zai / glm-5.4)
  stateDir: string; workDir: string; secretsFile: string;
  /** 専門家 1 人の調べ物に使う安いモデル。 */
  lightModel?: string;
  /** 月の額。日割りのペースを決めるためだけに使う。 */
  monthlyUsd?: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const target = env.GPT_HUB === "1" ? "gpt" : env.OPENAI_HUB === "1" ? "openai" : "glm";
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
    stateDir: env.GLM_HUB_STATE ?? path.join(home, `.local/state/${target}-hub`),
    workDir: env.GLM_HUB_WORK ?? path.join(home, `work/${target}-hub`),
    ...(env.OPENAI_HUB_LIGHT_MODEL ? { lightModel: env.OPENAI_HUB_LIGHT_MODEL } : {}), ...(Number(env.OPENAI_HUB_MONTHLY_USD) ? { monthlyUsd: Number(env.OPENAI_HUB_MONTHLY_USD) } : {}),
    secretsFile: env.GLM_HUB_SECRETS ?? path.join(home, ".config/glm-hub/secrets.json"),
  };
}

export const capabilities = (cfg: Config) => ["general", "oci-git", cfg.target];
export const modelName = (cfg: Config) => cfg.provider + "/" + cfg.model;

// ---- 依頼と結果 ----

export interface Evidence { id: string; ok: boolean; evidence: string }
export interface Artifact { repo: string; branch?: string; commit: string }
/** ハブに保存する途中の記録 (cloudflare/event-hub/hub/progress.ts)。 */
export interface Notes {
  checks?: Evidence[]; findings?: string; decisions?: string[]; ruledOut?: string[]; notes?: string[]; next?: string;
}
export interface Task {
  taskId: string; requestId: string; title: string; body: string;
  /** 流れの中での名前と、することの種類。 */
  stage: string; kind: "investigate" | "merge" | "work" | "verify" | "recruit";
  /** 専門家としての役と、仲間の途中の記録。recruit なら、指名できる担当。 */
  role?: string; team?: unknown[]; capabilities?: string[];
  /** この点に付いたスキルの名前と、ふだんは渡さない道具。 */
  skills?: string[]; tools?: string[];
  /** 条件がそろうまで、同じ担当を続けて動かす回数の上限。 */
  turns?: number;
  /** この段階ですること、証拠を出す条件、依頼全体の目標、選べる結果。 */
  do?: string; checks?: { id: string; text: string }[]; goals?: { id: string; text: string }[]; outcomes?: string[];
  /** 前の担当までの記録と履歴。 */
  progress?: { artifacts?: Artifact[]; [key: string]: unknown };
  history?: unknown[];
  minutesLeft: number;
  receivedAt: string; started?: boolean; result?: Result;
}
export interface Result extends Notes {
  requestId: string; result: "done" | "handoff" | "needs_input" | "failed";
  reason?: "limit" | "timeout" | "interrupted" | "error"; resetAt?: string; question?: string; outcome?: string; flow?: unknown; experts?: unknown;
  summary: string; repo?: string; branch?: string; commits?: number; diffstat?: string; artifacts?: Artifact[]; finishedAt: string;
}

export function makeResult(fields: Omit<Result, "finishedAt">, now = new Date()): Result {
  return { ...fields, finishedAt: now.toISOString() };
}

/** ハブから届いた data を確かめて依頼にする。合わなければ null。 */
export function toTask(data: unknown, now: Date): Task | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (typeof d.requestId !== "string" || !/^req_[0-9a-f]{48}$/.test(d.requestId)) return null;
  if (typeof d.taskId !== "string" || !/^task_[0-9a-f]{32}$/.test(d.taskId)) return null;
  if (typeof d.title !== "string" || !d.title || typeof d.body !== "string" || !d.body) return null;
  if (typeof d.stage !== "string" || !/^[a-z][a-z0-9_-]{0,39}$/.test(d.stage)) return null;
  if (d.kind !== "investigate" && d.kind !== "merge" && d.kind !== "work" && d.kind !== "verify" && d.kind !== "recruit") return null;
  return {
    taskId: d.taskId, requestId: d.requestId, title: d.title, body: d.body, stage: d.stage, kind: d.kind,
    ...(typeof d.do === "string" ? { do: d.do } : {}), ...(typeof d.role === "string" ? { role: d.role } : {}),
    ...(Array.isArray(d.team) ? { team: d.team } : {}), ...(Array.isArray(d.capabilities) ? { capabilities: d.capabilities as string[] } : {}),
    ...(Array.isArray(d.skills) ? { skills: d.skills as string[] } : {}), ...(Array.isArray(d.tools) ? { tools: d.tools as string[] } : {}), ...(typeof d.turns === "number" ? { turns: d.turns } : {}),
    ...(Array.isArray(d.checks) ? { checks: d.checks as Task["checks"] & object } : {}),
    ...(Array.isArray(d.goals) ? { goals: d.goals as Task["goals"] & object } : {}),
    ...(Array.isArray(d.outcomes) ? { outcomes: d.outcomes as string[] } : {}),
    ...(d.progress ? { progress: d.progress as Task["progress"] & object } : {}),
    ...(Array.isArray(d.history) ? { history: d.history } : {}),
    minutesLeft: typeof d.minutesLeft === "number" ? d.minutesLeft : TASK_TIMEOUT_MS / 60_000,
    receivedAt: now.toISOString(),
  };
}

/** 上限の文面から戻る時刻を読む。Z.AI の時刻は UTC+8。上限でなければ null、時刻が無ければ { at: undefined }。 */
export function limitOf(message: string | undefined, now = Date.now()): { at?: Date } | null {
  if (!message || !/usage limit|limit reached|rate limit|1308|1310|insufficient_quota|exceeded your current quota|hard limit/i.test(message)) return null;
  // Codex は「try again in 2 days 3 hours 4 minutes」。
  const wait = /try again in ((?:\d+ (?:day|hour|minute)s?\s*)+)/i.exec(message)?.[1];
  if (wait) {
    const unit = { day: 86_400_000, hour: 3_600_000, minute: 60_000 };
    return { at: new Date(now + [...wait.matchAll(/(\d+) (day|hour|minute)/gi)].reduce((n, [, v, u]) => n + Number(v) * unit[u!.toLowerCase() as keyof typeof unit], 0)) };
  }
  const m = /reset at (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)/i.exec(message);
  if (!m) return {};
  const at = new Date(`${m[1]}T${m[2]}+08:00`);
  return Number.isNaN(at.getTime()) ? {} : { at };
}

// ---- 状態 ----

export async function writeJson(file: string, v: unknown) {
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(v, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(tmp, file);
}
export async function readJson<T>(file: string): Promise<T | null> {
  try { return JSON.parse(await fs.readFile(file, "utf8")) as T; } catch { return null; }
}

export class Store {
  readonly dir: string;
  constructor(dir: string) { this.dir = dir; }
  q(id: string) { return path.join(this.dir, "queue", `${id}.json`); }
  d(id: string) { return path.join(this.dir, "done", `${id}.json`); }
  async init() {
    for (const sub of ["queue", "done", "run", "sessions", "pi"]) await fs.mkdir(path.join(this.dir, sub), { recursive: true, mode: 0o700 });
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
    await fs.rm(path.join(this.dir, "run", t.requestId), { recursive: true, force: true });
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

// ---- 常駐 ----

export interface Deps {
  work: (t: Task, signal: AbortSignal) => Promise<Result>;
  /** 途中で止まった依頼の変更を枝に残し、interrupted を返す。 */
  salvage: (t: Task) => Promise<Result>;
  /** モデルが残した途中の記録。 */
  notes: (requestId: string) => Promise<Notes | null>;
  /** 仲間の専門家の途中の記録を、モデルの道具から読める所に置く。 */
  team: (requestId: string, team: unknown) => Promise<void>;
  now: () => number;
}

export class Daemon {
  private running: Promise<void> | null = null;
  private again = false;
  private current: { requestId: string; abort: AbortController; sent: string } | null = null;
  private linkedAt: number;
  readonly conns = new Set<(m: unknown) => void>();
  readonly store: Store;
  readonly deps: Deps;
  constructor(store: Store, deps: Deps) {
    this.store = store;
    this.deps = deps;
    this.linkedAt = deps.now();
  }

  private send(m: unknown) { for (const w of this.conns) w(m); }

  /** ハブの作業を 1 件受ける。終えた作業の送り直しには結果を返し直す。 */
  async take(data: unknown): Promise<Result | null> {
    const t = toTask(data, new Date(this.deps.now()));
    if (!t) { console.error("形の合わない依頼を捨てた"); return null; }
    const done = await this.store.done(t.requestId);
    if (done?.result) return done.result;
    if (await this.store.add(t)) {
      console.log(`受けた ${t.requestId} (${t.taskId} ${t.stage})`);
      void this.pump();
    }
    return null;
  }

  async ack(requestId: unknown) {
    const t = (await this.store.queued()).find((x) => x.requestId === requestId && x.result);
    if (t) await this.store.finish(t);
  }

  /** ハブがもう担当と見なしていない作業を止める。 */
  stop(requestId: unknown, why: string) {
    if (this.current?.requestId !== requestId) return;
    console.log(`止める ${String(requestId)} (${why})`);
    this.current!.abort.abort(why);
  }

  /** ハブがまだ受け取っていない結果 (つながるたびに送り直す)。 */
  async unacked(): Promise<Result[]> {
    return (await this.store.queued()).filter((t) => t.result).map((t) => t.result!);
  }

  async recover() {
    for (const t of await this.store.queued()) {
      if (!t.started || t.result) continue;
      t.result = await this.deps.salvage(t);
      await this.store.save(t);
    }
  }

  /** 生きている合図と、変わった途中の記録を送る。つながりが無いまま期限を過ぎたら止める。 */
  async beat() {
    const now = this.deps.now();
    if (this.conns.size) this.linkedAt = now;
    else if (this.current && now - this.linkedAt > LEASE_MS) this.stop(this.current.requestId, "ハブと 5 分つながらない");
    const cur = this.current;
    if (cur && this.conns.size) {
      const notes = await this.deps.notes(cur.requestId), text = JSON.stringify(notes);
      if (notes && text !== cur.sent) {
        this.send({ type: "progress", data: { requestId: cur.requestId, ...notes } });
        cur.sent = text;
      }
    }
    this.send({ type: "ping", active: (await this.store.queued()).filter((t) => !t.result).map((t) => t.requestId) });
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
      const started = Date.now(), abort = new AbortController();
      this.current = { requestId: next.requestId, abort, sent: "" };
      try {
        next.result = await this.deps.work(next, abort.signal);
      } finally {
        this.current = null;
      }
      console.log(`終えた ${next.requestId} ${next.result.result}${next.result.reason ? `/${next.result.reason}` : ""} ${Math.round((Date.now() - started) / 1000)}s`);
      await this.store.save(next);
      if (!this.conns.size) console.log(`結果 ${next.requestId} はハブがつないできたら送る`);
      this.send({ type: "result", data: next.result });
    }
  }
}

/** ハブとの 1 本の接続。1 行 1 つの JSON を読む。 */
export function serveConnection(sock: Socket, daemon: Daemon, offer: { model: string; capabilities: () => Promise<string[]> }) {
  const write = (m: unknown) => { if (!sock.destroyed) sock.write(JSON.stringify(m) + "\n"); };
  daemon.conns.add(write);
  sock.on("close", () => { daemon.conns.delete(write); });
  sock.on("error", (e) => { console.error(`接続のエラー: ${e.message}`); });
  sock.setNoDelay(true);
  write({ type: "ping" });
  void daemon.unacked().then((rs) => { for (const r of rs) write({ type: "result", data: r }); });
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
        let msg: { type?: unknown; data?: unknown; requestId?: unknown; team?: unknown };
        try { msg = JSON.parse(line) as typeof msg; } catch { return; }
        if (msg.type === "offer") {
          const busy = (await daemon.store.queued()).some((t) => !t.result);
          write({ type: "pull", model: offer.model, capabilities: busy ? [] : await offer.capabilities() });
        } else if (msg.type === "task") {
          const again = await daemon.take(msg.data);
          if (again) write({ type: "result", data: again });
        } else if (msg.type === "stop") daemon.stop(msg.requestId, "ハブが取り消したか、期限が切れた");
        else if (msg.type === "team" && typeof msg.requestId === "string") await daemon.deps.team(msg.requestId, msg.team);
        else if (msg.type === "ack") await daemon.ack(msg.requestId);
      }).catch((e) => { console.error(`行を扱えなかった: ${(e as Error).message}`); });
    }
  });
}
