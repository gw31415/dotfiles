// 共通の受付。依頼 1 件に、合格条件・今の段階・途中の記録・履歴・外への操作を置き、次の行き先は flow.ts の表で決める。
// 回数と時間の上限はここで守る (受け手や本文の言い分に任せない)。
// DO 内の同期 SQL のみ。取得から担当確定までネットワークを待たない。
import { category } from "./category.ts";
import { Evaluation } from "./evaluation.ts";
import { next, RETRY, STAGES, type Outcome, type Stage } from "./flow.ts";
import { CHECK_ID, empty, merge, missing, passed, progressProperties, type Check, type Progress } from "./progress.ts";
import { validate } from "./schema.ts";
import { randomHex } from "./webhook.ts";
import type { SqlLike } from "./context.ts";

type Args = Record<string, unknown>;
type Verify = "none" | "submitter" | "other";
interface Spec {
  title: string; body: string; capability: string; category?: unknown;
  checks?: Check[]; verify?: Verify; verifyCapability?: string; investigate?: boolean; maxRepairs?: number; minutes?: number;
}
interface Row {
  id: string; source: string; spec: string; capability: string; avoid: string; state: string; owner: string | null; rid: string | null;
  until_ms: number; attempts: number; tried: string; result: string | null; created: number;
  stage: Stage; progress: string; history: string; claims: number; repairs: number; mark: number;
  used_ms: number; claimed_ms: number; worker: string | null; work_rid: string | null;
}
interface Past { stage: string; agent: string | null; outcome: string; summary?: string; seconds: number; at: string }

const MIN = 60_000;
const REPORT = ["requestId", "result", "reason", "resetAt", "summary", "repo", "branch", "commits", "diffstat", "finishedAt"];
/** 取得の期限。更新のたびに延びる。 */
const LEASE_MS = 5 * MIN;
/** 前進の無い試行をこの回数で打ち切る。 */
const MAX_ATTEMPTS = 3;
/** 前進していても、取得はこの回数まで。 */
const MAX_CLAIMS = 20;
/** 失敗した担当が同じ段階を取り直すまで。 */
const REST_MS = 30 * MIN;
const DEFAULT_REPAIRS = 2;
const DEFAULT_MINUTES = 360;
/** 12/18 からある表に後から足した列。 */
const COLUMNS: [string, string][] = [
  ["stage", "TEXT NOT NULL DEFAULT 'work'"], ["progress", "TEXT NOT NULL DEFAULT '{}'"], ["history", "TEXT NOT NULL DEFAULT '[]'"],
  ["claims", "INTEGER NOT NULL DEFAULT 0"], ["repairs", "INTEGER NOT NULL DEFAULT 0"], ["mark", "INTEGER NOT NULL DEFAULT 0"],
  ["used_ms", "INTEGER NOT NULL DEFAULT 0"], ["claimed_ms", "INTEGER NOT NULL DEFAULT 0"], ["worker", "TEXT"], ["work_rid", "TEXT"],
];

function str(x: unknown, n: number) {
  if (typeof x !== "string" || !x.trim() || x.length > n) throw Error("invalid task field");
  return x;
}
const clip = (s: unknown, n: number) => typeof s === "string" ? (s.length > n ? s.slice(0, n - 1).toWellFormed() + "…" : s) : undefined;
const specOf = (row: Row) => JSON.parse(row.spec) as Spec;
const progressOf = (row: Row): Progress => ({ ...empty(), ...JSON.parse(row.progress) as Partial<Progress> });
const limitOf = (spec: Spec) => (spec.minutes ?? DEFAULT_MINUTES) * MIN;

export class Board {
  readonly evaluation: Evaluation;
  private readonly sql: SqlLike;
  private readonly now: () => number;
  private readonly sendNotice: (capability: string) => unknown;
  private readonly changed: () => void;

  constructor(sql: SqlLike, now: () => number, notice: (capability: string) => unknown = () => {}, changed: () => void = () => {}) {
    this.sendNotice = notice;
    this.changed = changed;
    this.evaluation = new Evaluation(sql);
    this.sql = sql;
    this.now = now;
    this.q(`CREATE TABLE IF NOT EXISTS task_board (
      id TEXT PRIMARY KEY, source TEXT, idem TEXT, spec TEXT, capability TEXT, avoid TEXT,
      state TEXT DEFAULT 'waiting', owner TEXT, rid TEXT, until_ms INTEGER DEFAULT 0,
      attempts INTEGER DEFAULT 0, tried TEXT DEFAULT '{}', result TEXT, created INTEGER,
      UNIQUE(source,idem))`);
    const have = new Set(this.sql.exec("PRAGMA table_info(task_board)").toArray().map((c) => c.name));
    for (const [name, type] of COLUMNS) if (!have.has(name)) this.q(`ALTER TABLE task_board ADD COLUMN ${name} ${type}`);
    // 前の形 (担当の名前の配列) は期限を持たないので、休みを解いて始める。作業中のものは今から数える。
    this.q("UPDATE task_board SET tried='{}',until_ms=CASE WHEN state='waiting' THEN 0 ELSE until_ms END WHERE tried LIKE '[%'");
    this.q("UPDATE task_board SET claimed_ms=?,work_rid=rid,worker=owner WHERE state='working' AND claimed_ms=0", this.now());
    this.sql.exec("CREATE TABLE IF NOT EXISTS task_operations(task TEXT, key TEXT, state TEXT NOT NULL, ref TEXT, agent TEXT, at INTEGER, PRIMARY KEY(task,key))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS task_delivery(agent TEXT, seq INTEGER, ts INTEGER, PRIMARY KEY(agent,seq))");
    this.sql.exec("CREATE TABLE IF NOT EXISTS task_notice(task TEXT PRIMARY KEY, cursor TEXT NOT NULL)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS task_trace(
      agent TEXT NOT NULL, ts INTEGER NOT NULL, operation TEXT NOT NULL,
      claimId TEXT, requestId TEXT, taskCursor TEXT, triggerCursor TEXT, runId TEXT, delivered INTEGER, outcome TEXT NOT NULL)`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS trace_claim ON task_trace(agent,claimId,operation)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS trace_rid ON task_trace(agent,requestId,operation)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS trace_owner ON task_trace(agent,ts)");
    this.q("CREATE INDEX IF NOT EXISTS board_state ON task_board(state,until_ms)");
  }

  private q(s: string, ...args: unknown[]) { return this.sql.exec(s, ...args).toArray() as unknown as Row[]; }
  private notice(id: string, capability: string) {
    const cursor = this.sendNotice(capability);
    if (typeof cursor === "string") this.sql.exec("INSERT OR REPLACE INTO task_notice VALUES(?,?)", id, cursor);
  }

  // ---- 出し手 ----
  submit(p: string, a: Args) {
    const key = str(a.key, 160), title = str(a.title, 80), body = str(a.body, 4000);
    const capability = str(a.capability ?? "general", 80);
    const checks = a.checks as Check[] | undefined;
    if (checks && (!checks.length || checks.length > 12 || new Set(checks.map((c) => c.id)).size !== checks.length ||
      checks.some((c) => !new RegExp(CHECK_ID).test(c.id) || !str(c.text, 300)))) throw Error("invalid checks");
    const verify = a.verify as Verify | undefined;
    if (verify && verify !== "none" && !checks) throw Error("verify needs checks");
    if (a.verifyCapability !== undefined && verify !== "other") throw Error("verifyCapability needs verify: other");
    const kind = category(title, a.category);
    const spec: Spec = {
      title, body, capability, category: a.category,
      ...(checks ? { checks, verify: verify ?? "submitter" } : {}),
      ...(a.verifyCapability !== undefined ? { verifyCapability: str(a.verifyCapability, 80) } : {}),
      ...(a.investigate ? { investigate: true } : {}),
      ...(a.maxRepairs !== undefined ? { maxRepairs: a.maxRepairs as number } : {}),
      ...(a.minutes !== undefined ? { minutes: a.minutes as number } : {}),
    };
    const json = JSON.stringify(spec);
    const prior = this.q("SELECT * FROM task_board WHERE source=? AND idem=?", p, key)[0];
    if (prior) {
      if (prior.spec !== json) throw Error("key reused with different task");
      return this.view(prior);
    }
    const id = "task_" + randomHex(16);
    const row = this.q("INSERT INTO task_board(id,source,idem,spec,capability,avoid,created,stage) VALUES (?,?,?,?,?,'',?,?) RETURNING *",
      id, p, key, json, capability, this.now(), spec.investigate ? "investigate" : "work")[0]!;
    this.evaluation.classify(id, kind);
    this.notice(id, capability);
    return this.view(row);
  }

  private own(p: string, id: unknown): Row {
    const row = this.q("SELECT * FROM task_board WHERE source=? AND id=?", p, str(id, 80))[0];
    if (!row) throw Error("unknown task");
    return row;
  }

  status(p: string, id: unknown) {
    this.expire();
    return this.view(this.own(p, id));
  }

  cancel(p: string, id: unknown) {
    this.expire();
    const row = this.own(p, id);
    if (!["done", "failed", "cancelled"].includes(row.state)) {
      if (row.state === "working") this.sql.exec("DELETE FROM harness_runs WHERE ended IS NULL AND rid=?", row.rid);
      this.q("UPDATE task_board SET state='cancelled',rid=NULL,until_ms=0 WHERE id=?", row.id);
      this.changed();
    }
    return this.view(this.own(p, id));
  }

  /** 出し手が成果を確かめた結果。1 つでも違えば作業に戻る。 */
  verdict(p: string, a: Args) {
    const row = this.own(p, a.taskId), spec = specOf(row), checks = spec.checks ?? [];
    if (row.state !== "review") throw Error(`unhandled transition: ${row.state}/verdict`);
    const progress = merge(progressOf(row), { checks: a.checks }, checks, "verified", p, this.now());
    const unseen = checks.filter((c) => !progress.verified[c.id]).map((c) => c.id);
    const wrong = checks.some((c) => progress.verified[c.id]?.ok === false);
    if (unseen.length && !wrong) {
      this.q("UPDATE task_board SET progress=? WHERE id=?", JSON.stringify(progress), row.id);
      return { accepted: false, missing: unseen };
    }
    this.advance(row, wrong ? "wrong_output" : "passed", progress, { agent: p, summary: a.note, seconds: 0 });
    return { accepted: true, ...this.view(this.own(p, a.taskId)) };
  }

  /** 担当の質問への答え。聞いた段階から続ける。 */
  answer(p: string, a: Args) {
    const row = this.own(p, a.taskId), progress = progressOf(row), answer = str(a.answer, 2000);
    if (row.state !== "asking") throw Error(`unhandled transition: ${row.state}/answered`);
    const { question, ...rest } = progress;
    this.advance(row, "answered", { ...rest, answers: [...progress.answers, { question: question ?? "", answer }].slice(-10) }, { agent: p, seconds: 0 });
    return { accepted: true, ...this.view(this.own(p, a.taskId)) };
  }

  // ---- 担当 ----
  private find(p: string, caps: string[] | null) {
    this.expire();
    return this.q(`SELECT * FROM task_board WHERE state='waiting' AND avoid<>?
      AND (? IS NULL OR capability IN (SELECT value FROM json_each(?)))
      AND coalesce((SELECT value FROM json_each(tried) WHERE key=?),0)<=? ORDER BY rowid LIMIT 1`,
      p, caps ? 1 : null, JSON.stringify(caps), p, this.now())[0];
  }
  available(p: string, caps: string[] | null) { return !!this.find(p, caps); }

  claim(p: string, caps: string[], model?: unknown) {
    return this.claimWithTrace(p, caps, model, undefined, undefined).task;
  }
  // The submitted task notice is not necessarily the wake-up event. Keep them separate.
  claimWithTrace(p: string, caps: string[], model: unknown, cursor: unknown, run: unknown) {
    const trigger = typeof cursor === "string" && /^[1-9][0-9]{0,18}$/.test(cursor) ? cursor : null;
    const runId = typeof run === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(run) ? run : null;
    const claimId = "claim_" + randomHex(24);
    const task = this.take(p, caps, model);
    this.sql.exec(`INSERT INTO task_trace VALUES(?,?,'claim',?,?,
      (SELECT cursor FROM task_notice WHERE task=?),?,?,?,?)`, p, this.now(), claimId,
      task?.requestId ?? null, task?.taskId ?? null, trigger, runId,
      trigger === null ? null : Number(this.sql.exec("SELECT 1 FROM task_delivery WHERE agent=? AND seq=?", p, trigger).toArray().length > 0),
      task ? "claimed" : "empty");
    return { task, claimId };
  }
  private take(p: string, caps: string[], model?: unknown) {
    if (!Array.isArray(caps) || caps.length > 32 || caps.some((c) => typeof c !== "string" || c.length > 80)) throw Error("invalid capabilities");
    const row = this.find(p, caps);
    if (!row) return null;
    const rid = "req_" + randomHex(24), now = this.now(), spec = specOf(row), progress = progressOf(row);
    const verifying = row.stage === "verify";
    const picked = this.q(`UPDATE task_board SET state='working',owner=?,rid=?,until_ms=?,claimed_ms=?,mark=?,attempts=attempts+1,claims=claims+1,
      worker=CASE WHEN stage='verify' THEN worker ELSE ? END,work_rid=CASE WHEN stage='verify' THEN work_rid ELSE ? END
      WHERE id=? AND state='waiting' RETURNING *`, p, rid, now + Math.min(LEASE_MS, limitOf(spec) - row.used_ms), now,
      passed(verifying ? progress.verified : progress.claimed, spec.checks ?? []), p, rid, row.id)[0];
    if (!picked) return null;
    this.evaluation.start(rid, row.id, p, model, spec.capability, verifying, now);
    this.changed();
    return this.grant(picked);
  }
  /** 担当に渡すもの。依頼の本文と、前の担当までの記録。 */
  private grant(row: Row) {
    const { title, body, checks } = specOf(row);
    const { claimed, verified, ...progress } = progressOf(row);
    const side = (s: typeof claimed) => Object.fromEntries(Object.entries(s).map(([id, e]) => [id, { ok: e.ok, evidence: e.evidence }]));
    const notes = Object.fromEntries(Object.entries({ ...progress, claimed: side(claimed), verified: side(verified) })
      .filter(([, v]) => typeof v === "object" ? Object.keys(v).length : v));
    const history = (JSON.parse(row.history) as Past[]).slice(-5);
    const operations = this.operations(row.id);
    return {
      taskId: row.id, requestId: row.rid!, title, body, leaseUntil: row.until_ms, stage: row.stage,
      minutesLeft: Math.max(0, Math.floor((limitOf(specOf(row)) - row.used_ms) / MIN)),
      ...(checks ? { checks } : {}),
      ...(Object.keys(notes).length ? { progress: notes } : {}),
      ...(history.length ? { history } : {}),
      ...(operations.length ? { operations } : {}),
    };
  }
  activeCount(p: string) {
    return this.q("SELECT owner FROM task_board WHERE state='working' AND owner=? AND until_ms>?", p, this.now()).length;
  }
  active(p: string) {
    this.expire();
    return this.q("SELECT * FROM task_board WHERE state='working' AND owner=?", p).map((row) => this.grant(row));
  }
  private held(p: string, rid: unknown) {
    return this.q("SELECT * FROM task_board WHERE owner=? AND rid=? AND state='working' AND until_ms>?", p, str(rid, 80), this.now())[0];
  }
  private save(row: Row, a: Args): Progress {
    const given = Object.fromEntries(Object.keys(progressProperties).filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
    const errors = validate({ type: "object", additionalProperties: false, properties: progressProperties }, given);
    if (errors.length) throw Error(`invalid progress: ${errors[0]}`);
    const progress = merge(progressOf(row), given, specOf(row).checks ?? [], row.stage === "verify" ? "verified" : "claimed", row.owner!, this.now());
    const json = JSON.stringify(progress);
    if (json.length > 48_000) throw Error("progress too large");
    this.q("UPDATE task_board SET progress=? WHERE id=?", json, row.id);
    return progress;
  }

  /** 途中の記録を保存し、期限を延ばす。作業時間の上限より先へは延びない。 */
  renew(p: string, a: Args) {
    const row = this.held(p, a.requestId);
    if (!row) return { renewed: false, note: "期限切れか取り消し。作業を止める" };
    this.save(row, a);
    const left = limitOf(specOf(row)) - row.used_ms - (this.now() - row.claimed_ms);
    const until = this.now() + Math.min(LEASE_MS, left);
    this.q("UPDATE task_board SET until_ms=? WHERE id=?", until, row.id);
    return { renewed: true, leaseUntil: until, minutesLeft: Math.max(0, Math.floor(left / MIN)) };
  }

  finish(p: string, a: Args) {
    const result = this.complete(p, a);
    // Resolve IDs from this principal's own trace only. A rejected request may be foreign.
    this.sql.exec(`INSERT INTO task_trace SELECT agent,?,'finish',claimId,requestId,
      taskCursor,triggerCursor,runId,delivered,? FROM task_trace
      WHERE agent=? AND operation='claim' AND requestId=? ORDER BY rowid DESC LIMIT 1`,
      this.now(), result.accepted ? a.result : "rejected", p, a.requestId);
    return result;
  }
  private complete(p: string, a: Args): { accepted: boolean; missing?: string[]; note?: string; stage?: string; state?: string } {
    const lacking = (ids: string[], what: string) => ({ accepted: false, missing: ids, note: `まだ担当のまま。${what}を付けて tasks_finish をもう一度呼ぶ。送れない (道具の一覧が古い) なら handoff で返す` });
    const row = this.held(p, a.requestId);
    if (!row) return { accepted: false, note: "期限切れか取り消し。この受付番号ではもう終われない" };
    if (!["done", "failed", "handoff", "needs_input"].includes(a.result as string)) throw Error(`unhandled transition: ${row.stage}/${String(a.result)}`);
    str(a.summary, 4000);
    if (JSON.stringify(a).length > 24_000) throw Error("result too large");
    const checks = specOf(row).checks ?? [];
    let progress = this.save(row, a);
    let outcome: Outcome;
    if (a.result === "needs_input") {
      progress = { ...progress, question: str(a.question, 1000) };
      outcome = "missing_input";
    } else if (a.result === "handoff") outcome = "handoff";
    else if (a.result === "failed") {
      outcome = a.reason === "limit" ? "limited" : a.reason === "timeout" || a.reason === "interrupted" ? a.reason : "failed";
    } else if (row.stage === "investigate") {
      if (!progress.findings) return lacking(["findings"], "findings");
      outcome = "ready";
    } else if (row.stage === "work") {
      const left = missing(progress.claimed, checks);
      if (left.length) return lacking(left, "checks に、missing の id ごとの ok と evidence ");
      outcome = ({ other: "candidate", submitter: "submitted", none: "accepted" } as const)[specOf(row).verify ?? "none"];
    } else {
      const wrong = checks.some((c) => progress.verified[c.id]?.ok === false);
      const unseen = missing(progress.verified, checks);
      if (unseen.length && !wrong) return lacking(unseen, "checks に、missing の id ごとの ok と evidence ");
      outcome = wrong ? "wrong_output" : "passed";
    }
    if (row.stage === "work") {
      // 途中の記録は progress にあるので、結果には担当の報告だけを置く。
      const report = Object.fromEntries(REPORT.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
      this.q("UPDATE task_board SET result=? WHERE id=?", JSON.stringify(report), row.id);
    }
    this.advance(row, outcome, progress, { agent: p, summary: a.summary, resetAt: a.resetAt });
    const after = this.q("SELECT * FROM task_board WHERE id=?", row.id)[0]!;
    return { accepted: true, stage: after.stage, state: after.state };
  }

  /** 1 つの結果を表に通し、次の段階に置く。上限に達していれば、そこで止めて記録を残す。 */
  private advance(row: Row, outcome: Outcome, progress: Progress,
    by: { agent: string | null; summary?: unknown; seconds?: number; resetAt?: unknown; ended?: number }) {
    const spec = specOf(row), checks = spec.checks ?? [], now = this.now();
    const working = row.state === "working";
    const spent = working ? Math.max(0, (by.ended ?? now) - row.claimed_ms) : 0;
    const used = row.used_ms + spent;
    const at = row.state === "review" || row.state === "asking" ? row.state : row.stage;
    let attempts = row.attempts;
    if ((RETRY as readonly string[]).includes(outcome)) {
      // 満たした条件が増えた試行は数えない。上限で止まったのは担当の失敗ではない。
      if (passed(row.stage === "verify" ? progress.verified : progress.claimed, checks) > row.mark) attempts = 0;
      else if (outcome === "limited") attempts--;
    }
    let stop: string | undefined, to = next(at, outcome);
    if (to === "back") to = row.stage;
    const running = (STAGES as readonly string[]).includes(to);
    if (running && outcome === "wrong_output" && row.repairs >= (spec.maxRepairs ?? DEFAULT_REPAIRS)) stop = "repairs";
    else if (running && used >= limitOf(spec)) stop = "minutes";
    else if (running && row.claims >= MAX_CLAIMS) stop = "claims";
    else if (running && to === row.stage && at === row.stage && attempts >= MAX_ATTEMPTS) stop = "attempts";
    if (stop) to = next(at, "exhausted");

    if (outcome === "wrong_output") {
      // 合った条件の記録は残し、違った条件だけやり直す。何が違ったかは verified に残る。
      const claimed = Object.fromEntries(Object.entries(progress.claimed).filter(([id]) => progress.verified[id]?.ok !== false));
      progress = { ...progress, claimed };
    }
    if (outcome === "candidate" || outcome === "submitted") progress = { ...progress, verified: {} };
    const past: Past = {
      stage: at, agent: by.agent, outcome, ...(clip(by.summary, 600) ? { summary: clip(by.summary, 600)! } : {}),
      seconds: by.seconds ?? Math.round(spent / 1000), at: new Date(now).toISOString(),
    };
    const history = [...JSON.parse(row.history) as Past[], ...(outcome === "answered" ? [] : [past])].slice(-20);
    const same = to === row.stage && at === row.stage;
    const tried = same ? JSON.parse(row.tried) as Record<string, number> : {};
    // 何も足さずに返した担当にすぐ渡し直しても同じことになるので、先にほかの担当に見せる。
    const mine = Object.values(row.stage === "verify" ? progress.verified : progress.claimed);
    const idle = outcome === "handoff" && JSON.stringify(progress) === row.progress && !mine.some((e) => e.at >= row.claimed_ms);
    if (same && by.agent && (outcome === "failed" || outcome === "limited" || idle)) {
      const reset = typeof by.resetAt === "string" ? Date.parse(by.resetAt) : NaN;
      tried[by.agent] = outcome === "limited" && reset > now ? Math.min(reset, now + 24 * 60 * MIN) : now + (idle ? LEASE_MS : REST_MS);
    }
    const isStage = (STAGES as readonly string[]).includes(to);
    const capability = to === "verify" ? spec.verifyCapability ?? spec.capability : spec.capability;
    if (stop) this.q("UPDATE task_board SET result=json_set(coalesce(result,'{}'),'$.stopped',?) WHERE id=?", stop, row.id);
    this.q(`UPDATE task_board SET state=?,stage=?,capability=?,avoid=?,owner=CASE WHEN ? THEN NULL ELSE owner END,rid=NULL,until_ms=0,
      attempts=?,repairs=repairs+?,used_ms=?,progress=?,history=?,tried=? WHERE id=?`,
      isStage ? "waiting" : to, isStage ? to : row.stage, capability, to === "verify" ? row.worker ?? "" : "", isStage ? 1 : 0,
      same || !isStage ? attempts : 0, outcome === "wrong_output" && !stop ? 1 : 0, used, JSON.stringify(progress), JSON.stringify(history), JSON.stringify(tried), row.id);
    if (working) this.evaluation.end(row.rid!, outcome, by.ended ?? now);
    if ((outcome === "passed" || outcome === "wrong_output") && row.work_rid && row.worker !== by.agent) this.evaluation.grade(row.work_rid, outcome === "passed");
    if (isStage) this.notice(row.id, capability);
    this.changed();
  }

  // ---- 外への操作の記録 ----
  private operations(task: string) {
    return this.sql.exec("SELECT key,state,ref,agent,at FROM task_operations WHERE task=? ORDER BY at", task).toArray() as
      { key: string; state: string; ref: string | null; agent: string; at: number }[];
  }
  /**
   * 送信や作成など、二度すると困る操作の前後に呼ぶ。begin が proceed:true のときだけ行い、終わったら done。
   * 前の begin の結果が分からないままなら proceed:false。外の状態を見て、済んでいれば done、無ければ absent を記録してから begin し直す。
   */
  operation(p: string, a: Args) {
    const row = a.requestId !== undefined ? this.held(p, a.requestId) : this.own(p, a.taskId);
    if (!row) return { proceed: false, state: "expired", note: "期限切れか取り消し。操作をしない" };
    const key = str(a.key, 120), now = this.now();
    const prior = this.operations(row.id).find((o) => o.key === key);
    const put = (state: string) => this.sql.exec(`INSERT INTO task_operations VALUES(?,?,?,?,?,?) ON CONFLICT(task,key) DO UPDATE SET
      state=excluded.state,ref=coalesce(excluded.ref,ref),agent=excluded.agent,at=excluded.at`, row.id, key, state, a.ref ?? null, p, now);
    if (a.state === "begin") {
      if (prior && prior.state !== "absent") return { proceed: false, ...prior,
        ...(prior.state === "unknown" ? { note: "前の結果が分からない。外の状態を確かめ、済んでいれば done、無ければ absent を記録する" } : {}) };
      if (!prior && this.operations(row.id).length >= 50) throw Error("too many operations");
      put("unknown");
      return { proceed: true, key, state: "unknown" };
    }
    if (!prior || (a.state === "absent" && prior.state !== "unknown") || (a.state !== "done" && a.state !== "absent")) {
      throw Error(`unhandled transition: operation ${prior?.state ?? "none"}/${String(a.state)}`);
    }
    put(a.state);
    return { proceed: false, key, state: a.state };
  }

  // ---- 時間 ----
  due() {
    const lease = this.sql.exec("SELECT MIN(until_ms) AS due FROM task_board WHERE state='working'").toArray()[0]?.due as number | null;
    // 休んでいる担当が取り直せる時刻にも起きる。
    const rest = this.sql.exec("SELECT MIN(j.value) AS due FROM task_board, json_each(task_board.tried) AS j WHERE state='waiting' AND j.value>?", this.now()).toArray()[0]?.due as number | null;
    const all = [lease, rest].filter((t): t is number => typeof t === "number");
    return all.length ? Math.min(...all) : null;
  }
  expire() {
    for (const row of this.q("SELECT * FROM task_board WHERE state='working' AND until_ms<=?", this.now())) {
      this.advance(row, "expired", progressOf(row), { agent: row.owner, ended: row.until_ms });
    }
  }
  prune(before: number) {
    this.evaluation.prune(this.now());
    this.q("DELETE FROM task_board WHERE created<? AND state!='working'", before);
    this.sql.exec("DELETE FROM task_trace WHERE ts<?", before);
    this.sql.exec("DELETE FROM task_notice WHERE task NOT IN (SELECT id FROM task_board)");
    this.sql.exec("DELETE FROM task_operations WHERE task NOT IN (SELECT id FROM task_board)");
  }

  // ---- 読む ----
  trace(p: string) {
    return this.sql.exec(`SELECT ts,operation,claimId,requestId,taskCursor,triggerCursor,runId,delivered,outcome,
      CASE WHEN runId IS NULL THEN NULL ELSE 'caller-reported' END AS runSource
      FROM task_trace WHERE agent=? ORDER BY ts DESC,rowid DESC LIMIT 40`, p).toArray().map(({ delivered, ...row }) => ({ ...row, triggerDelivered: delivered === null ? null : delivered === 1 }));
  }
  private view(row: Row) {
    const spec = specOf(row), p = progressOf(row), checks = spec.checks ?? [];
    const ended = row.state === "done" || row.state === "failed";
    const rows = this.operations(row.id), history = JSON.parse(row.history) as Past[];
    const notes = Object.fromEntries((["artifacts", "findings", "decisions", "ruledOut", "next", "question", "answers"] as const)
      .filter((k) => Array.isArray(p[k]) ? p[k].length : p[k]).map((k) => [k, p[k]]));
    return {
      taskId: row.id, state: row.state, stage: row.stage, agent: row.state === "working" ? row.owner : row.worker, attempts: row.attempts,
      requestId: ended ? row.work_rid : null, data: row.result ? JSON.parse(row.result) as Args : null,
      ...(checks.length ? {
        checks: checks.map((c) => ({ ...c, claimed: p.claimed[c.id] ?? null, verified: p.verified[c.id] ?? null })),
        remaining: missing(spec.verify === "none" ? p.claimed : p.verified, checks),
      } : {}),
      ...notes,
      used: { minutes: Math.round(row.used_ms / MIN), ofMinutes: limitOf(spec) / MIN, repairs: row.repairs, ofRepairs: spec.maxRepairs ?? DEFAULT_REPAIRS },
      ...(history.length ? { history } : {}),
      ...(rows.length ? { operations: rows } : {}),
    };
  }
}
