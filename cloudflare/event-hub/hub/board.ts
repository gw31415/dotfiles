// 共通の受付。依頼 1 件に、合格条件・今の段階・途中の記録・履歴・外への操作を置き、次の行き先は flow.ts の表で決める。
// 回数と時間の上限はここで守る (受け手や本文の言い分に任せない)。
// DO 内の同期 SQL のみ。取得から担当確定までネットワークを待たない。
import { category } from "./category.ts";
import { Evaluation } from "./evaluation.ts";
import { DEFAULT_MINUTES, DEFAULT_REPAIRS, LEASE_MS, MAX_ATTEMPTS, MAX_CLAIMS, REST_MS, SPARE } from "./caps.ts";
import { check, checkExperts, covers, expertsSchema, goesBack, next, parse, RETRY, stageOf, template, type Branch, type Expert, type Flow, type Plan, type Stage } from "./flow.ts";
import { judge } from "./judge.ts";
import { CHECK_ID, empty, merge, missing, passed, progressProperties, resetVerification, type BranchResult, type Check, type Progress } from "./progress.ts";
import { validate } from "./schema.ts";
import { randomHex } from "./webhook.ts";
import type { SqlLike } from "./context.ts";
import { Troubles } from "./trouble.ts";

type Args = Record<string, unknown>;
interface Spec extends Plan { title: string; body: string; capability: string; category?: unknown; checks?: Check[]; flow?: Flow; maxRepairs?: number; minutes?: number; turns?: number; role?: string; skills?: string[]; tools?: string[] }
interface Row {
  id: string; source: string; spec: string; capability: string; avoid: string; state: string; owner: string | null; rid: string | null;
  until_ms: number; attempts: number; tried: string; result: string | null; created: number;
  stage: string; progress: string; history: string; claims: number; repairs: number; mark: number;
  used_ms: number; claimed_ms: number; worker: string | null; work_rid: string | null;
  /** 途中で差し替えた流れ。無ければ spec から作る。 */
  flow: string | null;
  /** 作る段階ごとの、最後に作った担当。 */
  makers: string;
  /** 枝の行: 元の依頼と、まだ合流していない印。 */
  parent: string | null; live: number;
}
interface Past { stage: string; agent: string | null; outcome: string; summary?: string; seconds: number; at: string }

const MIN = 60_000;
const REPORT = ["requestId", "result", "reason", "resetAt", "summary", "repo", "branch", "commits", "diffstat", "finishedAt"];
/** 12/18 からある表に後から足した列。 */
const COLUMNS: [string, string][] = [
  ["stage", "TEXT NOT NULL DEFAULT 'work'"], ["progress", "TEXT NOT NULL DEFAULT '{}'"], ["history", "TEXT NOT NULL DEFAULT '[]'"],
  ["claims", "INTEGER NOT NULL DEFAULT 0"], ["repairs", "INTEGER NOT NULL DEFAULT 0"], ["mark", "INTEGER NOT NULL DEFAULT 0"],
  ["used_ms", "INTEGER NOT NULL DEFAULT 0"], ["claimed_ms", "INTEGER NOT NULL DEFAULT 0"], ["worker", "TEXT"], ["work_rid", "TEXT"],
  // 2027-01-01、依頼ごとの流れ
  ["flow", "TEXT"], ["makers", "TEXT NOT NULL DEFAULT '{}'"], ["parent", "TEXT"], ["live", "INTEGER NOT NULL DEFAULT 1"],
];

function str(x: unknown, n: number) {
  if (typeof x !== "string" || !x.trim() || x.length > n) throw Error("invalid task field");
  return x;
}
const clip = (s: unknown, n: number) => typeof s === "string" ? (s.length > n ? s.slice(0, n - 1).toWellFormed() + "…" : s) : undefined;
const specOf = (row: Row) => JSON.parse(row.spec) as Spec;
const progressOf = (row: Row): Progress => ({ ...empty(), ...JSON.parse(row.progress) as Partial<Progress> });
const flowOf = (row: Row): Flow => {
  if (row.flow) return JSON.parse(row.flow) as Flow;
  const spec = specOf(row);
  return spec.flow ?? template(spec);
};
/** parallel の枝。流れに書いていなければ、recruit の担当が決めた専門家。 */
const crew = (row: Row): (Branch & { role?: string })[] => at(row).branches ?? progressOf(row).experts ?? [];
const at = (row: Row): Stage => stageOf(flowOf(row), row.stage)!;
/** 途中の記録のうち、この段階の担当が書く側。 */
const sideOf = (stage: Stage) => stage.kind === "verify" || stage.kind === "review" ? "verified" : "claimed";
const makesOrChecks = (stage: Stage) => stage.kind === "work" || stage.kind === "verify";
const ENDED = ["done", "failed", "cancelled"];
const limitOf = (spec: Spec) => (spec.minutes ?? DEFAULT_MINUTES) * MIN;

export interface View {
  taskId: string; state: string; stage: string; agent: string | null; attempts: number; requestId: string | null; data: Args | null;
  checks?: (Check & { claimed: unknown; verified: unknown })[]; remaining?: string[]; history?: Past[]; question?: string;
  used: Record<string, number>; [key: string]: unknown;
}

export class Board {
  readonly evaluation: Evaluation;
  readonly troubles: Troubles;
  private readonly sql: SqlLike;
  private readonly now: () => number;
  private readonly sendNotice: (capability: string) => unknown;
  private readonly changed: () => void;
  /** 1 つの担当だけが持つ capability (担当の名前と同じもの)。 */
  private readonly solo: ReadonlySet<string>;

  constructor(sql: SqlLike, now: () => number, notice: (capability: string) => unknown = () => {}, changed: () => void = () => {}, solo: ReadonlySet<string> = new Set()) {
    this.solo = solo;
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
    // 前の形: 出し手の確認は作業の段階のまま持っていた。避ける担当は 1 人だけだった。
    this.q("UPDATE task_board SET stage='review' WHERE state='review' AND stage='work'");
    this.q("UPDATE task_board SET makers=json_object('work',worker) WHERE makers='{}' AND worker IS NOT NULL AND stage IN ('verify','review')");
    this.q("UPDATE task_board SET avoid=CASE WHEN avoid='' THEN '[]' ELSE json_array(avoid) END WHERE avoid NOT LIKE '[%'");
    // 前の形: 調べてから作る印を、template と別に持っていた。
    this.q("UPDATE task_board SET spec=json_set(json_remove(spec,'$.investigate'),'$.template','investigate') WHERE json_extract(spec,'$.investigate') AND state NOT IN ('done','failed','cancelled')");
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
    this.troubles = new Troubles(sql, now);
  }

  private q(s: string, ...args: unknown[]) { return this.sql.exec(s, ...args).toArray() as unknown as Row[]; }
  private notice(id: string, capability: string) {
    if (capability === SPARE) return; // 急がない仕事で、購読している担当を起こさない
    const cursor = this.sendNotice(capability);
    if (typeof cursor === "string") this.sql.exec("INSERT OR REPLACE INTO task_notice VALUES(?,?)", id, cursor);
  }

  // ---- 出し手 ----
  submit(p: string, a: Args) {
    const key = str(a.key, 160), title = str(a.title, 80), body = str(a.body, 4000);
    const capability = str(a.capability ?? "general", 80);
    const checks = (a.checks as Check[] | undefined)?.length ? a.checks as Check[] : undefined; // 空は、条件なしと同じ
    if (checks && (checks.length > 12 || new Set(checks.map((c) => c.id)).size !== checks.length ||
      checks.some((c) => !new RegExp(CHECK_ID).test(c.id) || !str(c.text, 300)))) throw Error("invalid checks: 12 個まで。id は重ならない英小文字の名前、text は 300 文字まで");
    const verify = a.verify as Plan["verify"];
    if (verify && verify !== "none" && !checks) throw Error("verify needs checks: 確かめる合格条件を checks に書く");
    if (a.verifyCapability !== undefined && verify !== "other") throw Error("verifyCapability needs verify: other (別の担当に確かめさせるなら verify も書く)");
    if (a.template === "look" && checks) throw Error("look は調べるだけで、確かめる段階が無い。checks を省くか、ほかの template にする");
    const clash = a.flow === undefined ? [] : ["verify", "verifyCapability", "template"].filter((k) => a[k] !== undefined);
    if (clash.length) throw Error(`flow を書くときは ${clash.join("・")} を省く (確かめ方や調べ方は flow の段階で書く)`);
    const kind = category(title, a.category);
    const spec: Spec = {
      title, body, capability, category: a.category,
      ...(checks ? { checks, verify: verify ?? "submitter" } : {}),
      ...(a.verifyCapability !== undefined ? { verifyCapability: str(a.verifyCapability, 80) } : {}),
      ...(a.skills !== undefined ? { skills: a.skills as string[] } : {}), ...(a.tools !== undefined ? { tools: a.tools as string[] } : {}),
      ...(a.template !== undefined && a.template !== "standard" ? { template: a.template as Plan["template"] } : {}),
      ...(a.flow !== undefined ? { flow: parse(a.flow) } : {}),
      ...(a.maxRepairs !== undefined ? { maxRepairs: a.maxRepairs as number } : {}),
      ...(a.minutes !== undefined ? { minutes: a.minutes as number } : {}), ...(a.turns !== undefined ? { turns: a.turns as number } : {}),
    };
    const json = JSON.stringify(spec);
    const prior = this.q("SELECT * FROM task_board WHERE source=? AND idem=?", p, key)[0];
    if (prior) {
      if (prior.spec !== json) throw Error("key reused with different task: 同じ key で内容の違う依頼が既にある。別の用件なら key を変える");
      return this.view(prior);
    }
    this.inspect(spec.flow ?? template(spec), spec, !spec.flow);
    const id = "task_" + randomHex(16);
    this.evaluation.classify(id, kind);
    const row = this.q("INSERT INTO task_board(id,source,idem,spec,capability,avoid,created) VALUES (?,?,?,?,?,'[]',?) RETURNING *",
      id, p, key, json, capability, this.now())[0]!;
    this.enter(row, (spec.flow ?? template(spec)).start);
    return this.view(this.get(id));
  }
  /** 流れの全部の道を調べ、悪ければ直す所を全部返して断る。 */
  private inspect(flow: Flow, spec: Spec, trusted = false) {
    const bad = check(flow, { checks: (spec.checks ?? []).map((c) => c.id), capability: spec.capability, solo: this.solo, trusted });
    if (bad.length) throw Error(`invalid flow: ${bad.join(" / ")}`);
  }

  private get(id: string): Row { return this.q("SELECT * FROM task_board WHERE id=?", id)[0]!; }
  private rootOf(row: Row): Row { return row.parent ? this.get(row.parent) : row; }
  private branches(row: Row) { return this.q("SELECT * FROM task_board WHERE parent=? AND live=1 ORDER BY rowid", row.id); }
  /** 依頼全体の残り時間。動いている枝の分も引く。 */
  private left(row: Row) {
    const root = this.rootOf(row), now = this.now();
    const running = this.q("SELECT * FROM task_board WHERE (id=? OR parent=?) AND state='working'", root.id, root.id);
    return limitOf(specOf(root)) - root.used_ms - running.reduce((n, r) => n + Math.max(0, now - r.claimed_ms), 0);
  }

  /** 段階に入る。担当の段階なら待ちに、出し手の番ならその状態に、枝分かれなら枝を出す。 */
  private enter(row: Row, to: string) {
    const stage = stageOf(flowOf(row), to);
    if (!stage) { // done・failed・asking。段階はそのまま残す
      this.q("UPDATE task_board SET state=? WHERE id=?", to, row.id);
      if (row.parent) this.join(row.parent);
      return;
    }
    const spec = specOf(row), capability = stage.capability ?? spec.capability;
    const waits = stage.kind !== "review" && stage.kind !== "parallel";
    this.q("UPDATE task_board SET state=?,stage=?,capability=?,avoid=? WHERE id=?",
      waits ? "waiting" : stage.kind, to, capability, stage.kind === "verify" ? JSON.stringify(Object.values(JSON.parse(row.makers) as Record<string, string>)) : "[]", row.id);
    if (waits) this.notice(row.id, capability);
    if (stage.kind !== "parallel") return;
    const { branches: _, experts: __, ...progress } = progressOf(row);
    for (const b of crew(this.get(row.id))) {
      const id = "task_" + randomHex(16), cap = b.capability ?? spec.capability;
      const flow: Flow = { start: b.id, stages: [{ id: b.id, kind: "investigate", ...(b.do ? { do: b.do } : stage.do ? { do: stage.do } : {}), next: { ready: "done" } }] };
      const child: Spec = { title: spec.title, body: spec.body, capability: cap, flow, minutes: spec.minutes, ...(spec.turns ? { turns: spec.turns } : {}), ...(b.role ? { role: b.role } : {}), skills: [...(spec.skills ?? []), ...(stage.skills ?? []), ...(b.skills ?? [])], ...(spec.checks ? { checks: spec.checks, verify: "none" } : {}) };
      this.q("INSERT INTO task_board(id,source,idem,spec,capability,avoid,created,stage,progress,parent) VALUES (?,?,?,?,?,'[]',?,?,?,?)",
        id, row.source, id, JSON.stringify(child), cap, row.created, b.id, JSON.stringify(progress), row.id);
      this.evaluation.classify(id, category(spec.title, spec.category));
      this.notice(id, cap);
    }
  }
  /** 枝が終わるたびに呼ぶ。要る枝が全部そろったら合流に進み、要る枝が失敗したら残りを止める。 */
  private join(id: string) {
    const row = this.get(id);
    if (row.state !== "parallel") return;
    const rows = this.branches(row);
    const lost = rows.find((r) => ["failed", "cancelled"].includes(r.state) && !crew(row).find((b) => b.id === r.stage)?.optional);
    if (!lost && rows.some((r) => !ENDED.includes(r.state))) return;
    for (const r of rows) this.drop(r);
    this.q("UPDATE task_board SET live=0 WHERE parent=?", row.id);
    const branches = Object.fromEntries(rows.map((r): [string, BranchResult] => {
      const p = progressOf(r), { role } = specOf(r);
      return [r.stage, { agent: r.worker, ...(role ? { role } : {}), ...(p.notes.length ? { notes: p.notes } : {}), ...(p.findings ? { findings: p.findings } : {}), ...(p.artifacts.length ? { artifacts: p.artifacts } : {}),
        ...(r.state === "done" ? {} : { failed: this.stopped(r) ?? r.state }) }];
    }));
    const progress = { ...progressOf(row), branches };
    if (lost) this.advance(this.get(id), "stuck", progress, { agent: null, seconds: 0, summary: `枝 ${lost.stage} が終われなかった` }, this.stopped(lost) ?? "branch");
    else this.advance(this.get(id), "ready", progress, { agent: null, seconds: 0 });
  }
  private stopped(row: Row) { return (row.result ? JSON.parse(row.result) as Args : {}).stopped as string | undefined; }
  /** 終わっていない行を止める。 */
  private drop(row: Row) {
    if (ENDED.includes(row.state)) return;
    if (row.state === "working") this.sql.exec("DELETE FROM harness_runs WHERE ended IS NULL AND rid=?", row.rid);
    this.q("UPDATE task_board SET state='cancelled',rid=NULL,until_ms=0 WHERE id=?", row.id);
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
    if (!ENDED.includes(row.state)) {
      for (const r of [...this.branches(row), row]) this.drop(r);
      if (row.parent) this.join(row.parent);
      this.changed();
    }
    return this.view(this.own(p, id));
  }

  /** 出し手が成果を確かめた結果。1 つでも違えば作業に戻る。 */
  verdict(p: string, a: Args) {
    const row = this.own(p, a.taskId);
    if (row.state !== "review") throw Error(`unhandled transition: ${row.state}/verdict`);
    const stage = at(row), all = specOf(row).checks ?? [];
    const progress = merge(progressOf(row), { checks: a.checks }, covers(stage, all), "verified", p, this.now());
    const judged = judge(stage, a, progress, all);
    if ("missing" in judged) {
      this.q("UPDATE task_board SET progress=? WHERE id=?", JSON.stringify(progress), row.id);
      return { accepted: false, missing: judged.missing, note: "checks に、missing の id ごとの ok と evidence を付けてもう一度呼ぶ" };
    }
    this.advance(row, judged.outcome, progress, { agent: p, summary: a.note, seconds: 0 });
    return { accepted: true, ...this.view(this.own(p, a.taskId)) };
  }

  /** 担当の質問への答え。聞いた段階から続ける。acceptFlow なら、担当の案の流れに差し替えて、その最初の段階から続ける。 */
  answer(p: string, a: Args) {
    const own = this.own(p, a.taskId), answer = str(a.answer, 2000);
    // 枝の質問は、元の依頼の受付番号でも答えられる。
    const row = own.state === "parallel" ? this.branches(own).find((r) => r.state === "asking") ?? own : own;
    if (row.state !== "asking") throw Error(`unhandled transition: ${row.state}/answered`);
    const { question, proposal, ...rest } = progressOf(row);
    let to = row.stage;
    if (a.acceptFlow) {
      if (!proposal) throw Error("担当は流れの案を出していない。acceptFlow を省いて答える");
      this.inspect(proposal.flow, specOf(row));
      this.q("UPDATE task_board SET flow=? WHERE id=?", JSON.stringify(proposal.flow), row.id);
      // 調べた結果・成果物・証拠は残し、確かめた印だけ取り直す (新しい流れは、確かめる段階をもう一度通る)。
      rest.verified = {};
      to = proposal.flow.start;
    }
    this.q("UPDATE task_board SET progress=?,attempts=0,tried='{}' WHERE id=?",
      JSON.stringify({ ...rest, answers: [...rest.answers, { question: question ?? "", answer }].slice(-10) }), row.id);
    this.enter(this.get(row.id), to);
    this.changed();
    return { accepted: true, ...this.view(this.own(p, a.taskId)) };
  }

  // ---- 担当 ----
  private find(p: string, caps: string[] | null) {
    this.expire();
    return this.q(`SELECT * FROM task_board WHERE state='waiting' AND NOT EXISTS (SELECT 1 FROM json_each(avoid) WHERE value=?)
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
    let row = this.find(p, caps);
    // 枝が同時に待っている間に、全体の上限に達することがある。
    while (row && this.left(row) <= 0) {
      const root = this.rootOf(row);
      // ほかの枝が残り時間を使っている。終われば続きを決める。
      if (root.used_ms < limitOf(specOf(root))) return null;
      this.advance(row, "handoff", progressOf(row), { agent: null, seconds: 0 });
      row = this.find(p, caps);
    }
    if (!row) return null;
    if (this.rootOf(row).claims >= MAX_CLAIMS) {
      this.advance(row, "handoff", progressOf(row), { agent: null, seconds: 0 });
      return null;
    }
    const rid = "req_" + randomHex(24), now = this.now(), stage = at(row), checks = specOf(row).checks ?? [];
    const makes = sideOf(stage) === "claimed";
    const picked = this.q(`UPDATE task_board SET state='working',owner=?,rid=?,until_ms=?,claimed_ms=?,mark=?,attempts=attempts+1,
      worker=CASE WHEN ? THEN ? ELSE worker END,work_rid=CASE WHEN ? THEN ? ELSE work_rid END
      WHERE id=? AND state='waiting' RETURNING *`, p, rid, now + Math.min(LEASE_MS, this.left(row)), now,
      passed(progressOf(row)[sideOf(stage)], covers(stage, checks)), +makes, p, +makes, rid, row.id)[0];
    if (!picked) return null;
    this.q("UPDATE task_board SET claims=claims+1 WHERE id=?", this.rootOf(row).id);
    this.evaluation.start(rid, row.id, p, model, row.capability, !makes, now);
    this.changed();
    return this.grant(picked);
  }
  /** 担当に渡すもの。依頼の本文、この段階ですること、前の担当までの記録。 */
  private grant(row: Row) {
    const { title, body, checks, role, tools, turns, skills = [] } = specOf(row), stage = at(row), team = this.team(row);
    const { claimed, verified, proposal: _, experts: __, ...progress } = progressOf(row);
    const side = (s: typeof claimed) => Object.fromEntries(Object.entries(s).map(([id, e]) => [id, { ok: e.ok, evidence: e.evidence }]));
    const notes = Object.fromEntries(Object.entries({ ...progress, claimed: side(claimed), verified: side(verified) })
      .filter(([, v]) => typeof v === "object" ? Object.keys(v).length : v));
    const history = (JSON.parse(row.history) as Past[]).slice(-5);
    const operations = this.operations(row.id);
    // 担当が選べる結果。ready だけなら書かない。
    const own = sideOf(stage) === "claimed" ? Object.keys(stage.next).filter((k) => k !== "stuck") : [];
    const mine = covers(stage, checks ?? []);
    return {
      taskId: row.id, requestId: row.rid!, title, body, leaseUntil: row.until_ms, stage: row.stage, kind: stage.kind,
      // この点のコンテキスト: 読むスキル、使ってよい道具、役、仲間、前の点から受け取る記録。
      skills: [...new Set([...skills, ...(stage.skills ?? [])])], ...(tools ? { tools } : {}), ...(turns ? { turns } : {}), ...(role ? { role } : {}), ...(team ? { team } : {}), ...(stage.kind === "recruit" ? { capabilities: this.known(specOf(row)) } : {}),
      ...(stage.do ? { do: stage.do } : {}), ...(own.length > 1 ? { outcomes: own } : {}),
      minutesLeft: Math.max(0, Math.floor(this.left(row) / MIN)),
      // checks は自分が証拠を出す条件、goals は依頼全体の目標 (この段階では証拠を求めない)。
      ...(makesOrChecks(stage) && mine.length ? { checks: mine } : {}), ...(checks && !(makesOrChecks(stage) && mine.length === checks.length) ? { goals: checks } : {}),
      ...(Object.keys(notes).length ? { progress: notes } : {}),
      ...(history.length ? { history } : {}),
      ...(operations.length ? { operations } : {}),
    };
  }
  /** 専門家に見せる、同じ回の仲間の途中の記録。はじめから書いてある枝どうしは、見方が混ざらないように見せない。 */
  private team(row: Row) {
    if (!specOf(row).role || !row.parent) return null;
    return this.q("SELECT * FROM task_board WHERE parent=? AND live=1 AND id!=? ORDER BY rowid", row.parent, row.id).map((r) => {
      const p = progressOf(r);
      return { id: r.stage, role: specOf(r).role, state: r.state, ...(p.findings ? { findings: p.findings } : {}),
        ...(p.decisions.length ? { decisions: p.decisions } : {}), ...(p.ruledOut.length ? { ruledOut: p.ruledOut } : {}), ...(p.notes.length ? { notes: p.notes } : {}) };
    });
  }
  private known(spec: Spec) { return spec.capability === SPARE ? [SPARE] : [...new Set(["general", "oci-git", ...this.solo, spec.capability])]; }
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
    const progress = merge(progressOf(row), given, covers(at(row), specOf(row).checks ?? []), sideOf(at(row)), row.owner!, this.now());
    const json = JSON.stringify(progress);
    if (json.length > 48_000) throw Error("progress too large");
    this.q("UPDATE task_board SET progress=? WHERE id=?", json, row.id);
    return progress;
  }

  /** 途中の記録を保存し、期限を延ばす。作業時間の上限より先へは延びない。 */
  renew(p: string, a: Args): { renewed: boolean; leaseUntil?: number; minutesLeft?: number; team?: unknown[]; note?: string } {
    const row = this.held(p, a.requestId);
    if (!row) return { renewed: false, note: "期限切れか取り消し。作業を止める" };
    this.save(row, a);
    const left = this.left(row), team = this.team(row);
    const until = this.now() + Math.min(LEASE_MS, left);
    this.q("UPDATE task_board SET until_ms=? WHERE id=?", until, row.id);
    return { renewed: true, leaseUntil: until, minutesLeft: Math.max(0, Math.floor(left / MIN)), ...(team ? { team } : {}) };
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
    const row = this.held(p, a.requestId);
    if (!row) return { accepted: false, note: "期限切れか取り消し。この受付番号ではもう終われない" };
    if (!["done", "failed", "handoff", "needs_input"].includes(a.result as string)) throw Error(`unhandled transition: ${row.stage}/${String(a.result)}`);
    str(a.summary, 4000);
    if (JSON.stringify(a).length > 24_000) throw Error("result too large");
    const stage = at(row), all = specOf(row).checks ?? [];
    // 案の流れは、終える前に調べる。断ったら担当のまま直せる。
    let proposal: Progress["proposal"];
    if (a.flow !== undefined) {
      if (a.result !== "needs_input") throw Error("flow は result: needs_input と一緒に出す (出し手が認めるまで差し替わらない)");
      if (row.parent) throw Error("枝からは流れを変えられない。findings に書いて合流の担当に渡す");
      this.inspect(parse(a.flow), specOf(row));
      proposal = { flow: parse(a.flow), reason: str(a.question, 1000) };
    }
    if (a.experts !== undefined && a.result === "done") {
      if (stage.kind !== "recruit") throw Error("experts は recruit の段階だけで出す");
      const bad = [...validate(expertsSchema, a.experts), ...(Array.isArray(a.experts) ? checkExperts(a.experts as Expert[], this.known(specOf(row))) : [])];
      if (bad.length) return { accepted: false, missing: ["experts"], note: `まだ担当のまま。experts を直して tasks_finish をもう一度呼ぶ: ${bad.slice(0, 5).join(" / ")}` };
    }
    let progress = this.save(row, a), outcome: string;
    if (a.result === "needs_input") outcome = "missing_input";
    else if (a.result === "handoff") outcome = "handoff";
    else if (a.result === "failed") outcome = a.reason === "limit" ? "limited" : a.reason === "timeout" || a.reason === "interrupted" ? a.reason : "failed";
    else {
      const judged = judge(stage, a, progress, all);
      if ("missing" in judged) {
        const what = { findings: "findings に分かったこと", question: "question に出し手へ聞くこと", checks: "checks に、missing の id ごとの ok と evidence ", experts: "experts に、要る専門家 (id・role・do) " }[judged.need];
        return { accepted: false, missing: judged.missing, note: `まだ担当のまま。${what}を付けて tasks_finish をもう一度呼ぶ。送れない (道具の一覧が古い) なら handoff で返す` };
      }
      outcome = judged.outcome;
    }
    if (stage.kind === "recruit" && outcome === "ready") progress = { ...progress, experts: a.experts as Expert[] };
    if (outcome === "missing_input" || stage.next[outcome] === "asking") progress = { ...progress, question: str(a.question, 1000), ...(proposal ? { proposal } : {}) };
    if (sideOf(stage) === "claimed") {
      // 途中の記録は progress にあるので、結果には担当の報告だけを置く。
      const report = Object.fromEntries(REPORT.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
      this.q("UPDATE task_board SET result=? WHERE id=?", JSON.stringify(report), row.id);
    }
    this.advance(row, outcome, progress, { agent: p, summary: a.summary, resetAt: a.resetAt });
    const after = this.get(row.id);
    return { accepted: true, stage: after.stage, state: after.state };
  }

  /** 1 つの結果を流れに通し、次の段階に置く。上限に達していれば、そこで止めて記録を残す。lost は枝が終われなかった理由。 */
  private advance(row: Row, outcome: string, progress: Progress,
    by: { agent: string | null; summary?: unknown; seconds?: number; resetAt?: unknown; ended?: number }, lost?: string) {
    const flow = flowOf(row), stage = at(row), root = this.rootOf(row), spec = specOf(root), now = this.now();
    const checks = covers(stage, specOf(row).checks ?? []), side = sideOf(stage);
    const working = row.state === "working", retry = (RETRY as readonly string[]).includes(outcome);
    const spent = working ? Math.max(0, (by.ended ?? now) - row.claimed_ms) : 0, used = root.used_ms + spent;
    let attempts = row.attempts;
    if (retry) {
      // 満たした条件が増えた試行は数えない。上限で止まったのは担当の失敗ではない。
      if (passed(progress[side], checks) > row.mark) attempts = 0;
      else if (outcome === "limited") attempts--;
    }
    let to = retry ? row.stage : outcome === "missing_input" ? "asking" : lost ? stage.next.stuck ?? "failed" : next(stage, outcome);
    const back = !retry && !!stageOf(flow, to) && goesBack(flow, row.stage, to);
    let stop: string | undefined = lost;
    if (stageOf(flow, to)) {
      if (used >= limitOf(spec)) stop = "minutes";
      else if (root.claims >= MAX_CLAIMS) stop = "claims";
      else if (back && row.repairs >= (spec.maxRepairs ?? DEFAULT_REPAIRS)) stop = "repairs";
      else if (retry && attempts >= MAX_ATTEMPTS) stop = "attempts";
      // 全体の上限なら終わり。段階の中で尽きただけなら、流れに決めた逃げ道に進む。
      if (stop === "minutes" || stop === "claims") to = "failed";
      else if (stop && !lost) to = stage.next.stuck ?? "failed";
    }
    if (outcome.startsWith("wrong")) {
      // 合った条件の記録は残し、違った条件だけやり直す。何が違ったかは verified に残る。
      const claimed = Object.fromEntries(Object.entries(progress.claimed).filter(([id]) => progress.verified[id]?.ok !== false));
      progress = { ...progress, claimed };
    }
    const makes = stage.kind === "work" && !retry;
    if (makes) progress = resetVerification(progress);
    const past: Past = {
      stage: row.stage, agent: by.agent, outcome, ...(clip(by.summary, 600) ? { summary: clip(by.summary, 600)! } : {}),
      seconds: by.seconds ?? Math.round(spent / 1000), at: new Date(now).toISOString(),
    };
    const history = [...JSON.parse(row.history) as Past[], past].slice(-20);
    const same = to === row.stage;
    const tried = same && retry ? JSON.parse(row.tried) as Record<string, number> : {};
    // 何も足さずに返した担当にすぐ渡し直しても同じことになるので、先にほかの担当に見せる。
    const idle = outcome === "handoff" && JSON.stringify(progress) === row.progress && !Object.values(progress[side]).some((e) => e.at >= row.claimed_ms);
    if (same && by.agent && (outcome === "failed" || outcome === "limited" || idle)) {
      const reset = typeof by.resetAt === "string" ? Date.parse(by.resetAt) : NaN;
      tried[by.agent] = outcome === "limited" && reset > now ? Math.min(reset, now + 24 * 60 * MIN) : now + (idle ? LEASE_MS : REST_MS);
    }
    // 確かめる段階は、作った担当には渡さない。作る段階の無い流れでは、調べた担当に渡さない。
    const producing = stage.kind === "work" || (!flow.stages.some((s) => s.kind === "work") && side === "claimed");
    const makers = { ...JSON.parse(row.makers) as Record<string, string>, ...(producing && by.agent && !retry ? { [row.stage]: by.agent } : {}),
      ...(producing && stage.kind === "parallel" ? Object.fromEntries(Object.entries(progress.branches).flatMap(([id, b]) => b.agent ? [[`${row.stage}/${id}`, b.agent]] : [])) : {}) };
    if (stop && !stageOf(flow, to)) this.q("UPDATE task_board SET result=json_set(coalesce(result,'{}'),'$.stopped',?) WHERE id=?", stop, row.id);
    this.q("UPDATE task_board SET used_ms=used_ms+? WHERE id=?", spent, root.id);
    this.q(`UPDATE task_board SET owner=NULL,rid=NULL,until_ms=0,attempts=?,repairs=repairs+?,progress=?,history=?,tried=?,makers=? WHERE id=?`,
      (same && retry) || !stageOf(flow, to) ? attempts : 0, +(back && !stop), JSON.stringify(progress), JSON.stringify(history), JSON.stringify(tried), JSON.stringify(makers), row.id);
    if (working) this.evaluation.end(row.rid!, outcome, by.ended ?? now);
    if ((outcome === "passed" || outcome.startsWith("wrong")) && row.work_rid && row.worker !== by.agent) this.evaluation.grade(row.work_rid, outcome === "passed");
    this.enter(this.get(row.id), to);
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
    for (const { id } of this.q("SELECT * FROM task_board WHERE state='working' AND until_ms<=?", this.now())) {
      const row = this.get(id); // 前の行の失効で、依頼ごと終わっていることがある
      if (row.state === "working") this.advance(row, "expired", progressOf(row), { agent: row.owner, ended: row.until_ms });
    }
  }
  prune(before: number) {
    this.evaluation.prune(this.now());
    this.q("DELETE FROM task_board WHERE created<? AND state!='working' AND id NOT IN (SELECT parent FROM task_board WHERE parent IS NOT NULL AND state='working')", before);
    this.sql.exec("DELETE FROM task_trace WHERE ts<?", before);
    this.sql.exec("DELETE FROM task_notice WHERE task NOT IN (SELECT id FROM task_board)");
    this.sql.exec("DELETE FROM task_operations WHERE task NOT IN (SELECT id FROM task_board)");
  }

  // ---- 読む ----
  trace(p: string) {
    // 空振り (outcome: empty) は同じ主体の最後の 1 件だけ数える。64 秒ごとの poll で、実際に取得・終了した記録が埋まらないようにする。
    return this.sql.exec(`SELECT ts,operation,claimId,requestId,taskCursor,triggerCursor,runId,delivered,outcome,
      CASE WHEN runId IS NULL THEN NULL ELSE 'caller-reported' END AS runSource
      FROM task_trace WHERE agent=? AND (outcome!='empty' OR rowid=(SELECT rowid FROM task_trace WHERE agent=? AND outcome='empty'
        ORDER BY ts DESC,rowid DESC LIMIT 1)) ORDER BY ts DESC,rowid DESC LIMIT 40`, p, p).toArray().map(({ delivered, ...row }) => ({ ...row, triggerDelivered: delivered === null ? null : delivered === 1 }));
  }
  private view(row: Row): View {
    const spec = specOf(row), p = progressOf(row), checks = spec.checks ?? [], root = this.rootOf(row);
    const branches = this.branches(row), asking = branches.find((r) => r.state === "asking");
    const rows = this.operations(row.id), history = JSON.parse(row.history) as Past[];
    const notes = Object.fromEntries((["artifacts", "findings", "decisions", "ruledOut", "next", "question", "answers", "branches", "proposal"] as const)
      .filter((k) => p[k] && typeof p[k] === "object" ? Object.keys(p[k]!).length : p[k]).map((k) => [k, p[k]]));
    return {
      // 枝が動いている間も、出し手から見れば作業中。枝の質問は、依頼の質問として見せる。
      taskId: row.id, state: asking ? "asking" : row.state === "parallel" ? "working" : row.state, stage: row.stage,
      agent: row.state === "working" ? row.owner : row.worker, attempts: row.attempts,
      requestId: row.state === "done" || row.state === "failed" ? row.work_rid : null, data: row.result ? JSON.parse(row.result) as Args : null,
      ...(checks.length ? {
        checks: checks.map((c) => ({ ...c, claimed: p.claimed[c.id] ?? null, verified: p.verified[c.id] ?? null })),
        remaining: missing(spec.verify === "none" ? p.claimed : p.verified, checks),
      } : {}),
      ...notes,
      ...(branches.length ? { running: branches.map((r) => ({ branch: r.stage, ...(specOf(r).role ? { role: specOf(r).role } : {}), state: r.state, agent: r.owner ?? r.worker, attempts: r.attempts, ...(progressOf(r).next ? { next: progressOf(r).next } : {}) })) } : {}),
      ...(asking ? { question: `${asking.stage}: ${progressOf(asking).question ?? ""}` } : {}),
      used: { minutes: Math.round(root.used_ms / MIN), ofMinutes: limitOf(specOf(root)) / MIN, repairs: root.repairs, ofRepairs: specOf(root).maxRepairs ?? DEFAULT_REPAIRS, claims: root.claims, ofClaims: MAX_CLAIMS },
      ...(history.length ? { history } : {}),
      ...(rows.length ? { operations: rows } : {}),
    };
  }
}
