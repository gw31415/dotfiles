// 自律グラフの仕事のグラフ。元になる記録はこれだけで、依頼の本文は点と線から組み立てる (Ama、2027-01-02)。
//   点: 目標・気づき・仕事・学び・持ち主の一言。仕事の点は、自分に要るコンテキスト (対象・スキルの名前・条件) を持つ。
//   線: after 前の点から何を受け取るか (pass に渡す物の形)、for 何のため、again 変わったらもう一度進める点。
// 言葉の使い分け (Ama、2027-01-02): ループは、仕事が終わるまで 1 つの担当を動かし続けること。点 1 つと自分に戻る線で、点の中で回る
// (合格の条件がそろうまで受け手のプログラムが回す、oci/glm-hub/work.ts)。グラフは、どの担当を用意し、次に何を渡すかを決めるもの。
// 前の点への差し戻しや again はただの線。歩くのはプログラム (walker.ts) で、進みが無ければ間を倍に空けるので、止め方を線ごとに書かない。
// 担当の要らない点 (program) も同じ形で置く。
// 担当は近くを読み、点と線の案を出す。ここで検査してから入れる (同じ仕事の重なり、同じ形での出し直しもここで断る)。
// 決まり (持ち主の点・守り・合否) は、グラフを書き換える担当からは変えられない。
import type { SqlLike } from "./context.ts";
import { TEMPLATES } from "./flow.ts";
import { CHECK_ID, skillsSchema, type Artifact, type Check } from "./progress.ts";
import type { JsonSchema } from "./schema.ts";

export const KINDS = ["goal", "signal", "work", "lesson", "steer"] as const;
type Kind = (typeof KINDS)[number];
/**
 * open: 生きている (work なら待ち)。running: 担当が進めている。done・failed: 仕事が終わった。ask: 持ち主に決めてもらう。
 * used: 成果を取り込んだ (気づきなら手を打った)。dropped: やめた。
 */
const STATES = ["open", "running", "done", "failed", "ask", "used", "dropped"] as const;
export type State = (typeof STATES)[number];
const KEY = "^[a-z][a-z0-9-]{1,59}$", DAY = 86_400_000;
const MIN = 60_000, MAX_OPEN = { goal: 12, signal: 200, work: 40, lesson: 60, steer: 30 };
const KEEP_MS = 60 * DAY;

export interface Plan { repo?: string; area?: string; template?: (typeof TEMPLATES)[number]; checks?: Check[]; skills?: string[];
  /** 何度も進む点。変わったことがあれば minutes おき、何も出ない回が続くほど倍に空け、最長 max 分。 */
  every?: { minutes: number; max: number };
  /** 点の中のループの続き方: 何回まで続けて動かすか、全部で何分までか。 */
  loop?: { turns?: number; minutes?: number };
  /** 担当の要らない点。この名前のプログラムが進め、グラフを読み書きする。 */
  program?: string;
  /** 持ち主の点。担当からは変えられない。tools は、この点の担当にだけ渡す道具。 */
  fixed?: true; tools?: string[] }
export interface Result { summary?: string; findings?: string; artifacts?: Artifact[]; stopped?: string; question?: string }
export interface Node {
  key: string; kind: Kind; title: string; body: string; state: State; weight: number; plan: Plan; result: Result;
  /** 進めた回数・最後に始めた時刻・考え直す理由ができた時刻・何も出なかった回が続いた数。 */
  task: string | null; tries: number; ran: number; woke: number; idle: number; note: string | null; created: number; updated: number;
}
type Row = Omit<Node, "plan" | "result"> & { plan: string; result: string };
export interface Add extends Plan { key: string; kind: Kind; title: string; body?: string; weight?: number; for?: string[]; after?: Pass[]; again?: string[] }
/** 前の点の key と、そこから受け取る物の形。 */
export interface Pass { key: string; pass: string }
interface Change { key: string; state?: State; weight?: number; title?: string; body?: string; note?: string }

const text = (maxLength: number, description?: string): JsonSchema => ({ type: "string", minLength: 1, maxLength, ...(description ? { description } : {}) });
const key: JsonSchema = { type: "string", pattern: KEY, maxLength: 60 };
const keys = (description: string): JsonSchema => ({ type: "array", maxItems: 10, items: key, description });
const weight: JsonSchema = { type: "number", minimum: 0, maximum: 10, description: "重さ。大きいものから進む。既定 5" };
export const editProperties: Record<string, JsonSchema> = {
  add: { type: "array", maxItems: 20, description: "足す点。同じ key があれば中身を直す (やめた気づきは開き直さない)",
    items: { type: "object", additionalProperties: false, required: ["key", "kind", "title"], properties: {
      key: { ...key, description: "中身の分かる短い名前。例: blog-search-blank" },
      kind: { type: "string", enum: KINDS, description: "goal 続ける目標・signal 気づき・work 1 回で終わる仕事・lesson 次を変える学び・steer 持ち主の一言" },
      title: text(80), body: text(2400, "work なら、対象・いまの様子・求める結果。担当はこれだけを読んで動く"), weight,
      for: keys("何のためか (目標・気づき・一言の key)。work には必ず要る"), after: { type: "array", maxItems: 10, description: "先に終わっている必要のある work と、そこから受け取る物",
        items: { type: "object", additionalProperties: false, required: ["key", "pass"], properties: { key, pass: text(200, "渡してもらう物の形。例: 原因の場所と、確かめるコマンド") } } },
      again: keys("終わったらもう一度進める、every の付いた work の key。例: 直したら測り直す"),
      repo: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,39}/[A-Za-z0-9_.-]{1,100}$", maxLength: 140 },
      area: { type: "string", enum: ["harness"], description: "harness は、受付そのものの直し。確かめて自動で入る" },
      template: { type: "string", enum: TEMPLATES }, skills: skillsSchema,
      loop: { type: "object", additionalProperties: false, description: "点の中の続き方。条件がそろうまで同じ担当を動かし続ける回数と、全部の分数。ふつうは省く", properties: {
        turns: { type: "integer", minimum: 1, maximum: 20 }, minutes: { type: "integer", minimum: 10, maximum: 480 } } },
      every: { type: "object", additionalProperties: false, required: ["minutes", "max"], description: "何度も進める見張りなど。条件は付けない", properties: {
        minutes: { type: "integer", minimum: 30, maximum: 10080 }, max: { type: "integer", minimum: 60, maximum: 43200 } } },
      checks: { type: "array", maxItems: 8, description: "work の合格条件。実物で確かめられる結果で書く",
        items: { type: "object", additionalProperties: false, required: ["id", "text"], properties: { id: { type: "string", pattern: CHECK_ID, maxLength: 40 }, text: text(300) } } },
    } } },
  set: { type: "array", maxItems: 40, description: "今ある点を変える。動いている仕事を dropped にすると、その場で止まる",
    items: { type: "object", additionalProperties: false, required: ["key"], properties: {
      key, state: { type: "string", enum: STATES.filter((s) => s !== "running"), description: "open・done・failed・ask (持ち主に決めてもらう)・used (取り込んだ、手を打った)・dropped (やめた)" },
      weight, title: text(80), body: text(2400), note: text(600, "なぜそうしたか") } } },
  by: { type: "string", enum: ["agent", "program"], description: "グラフの中の担当やプログラムが書くときだけ付ける。目標と一言は変えられなくなる" },
  paused: { type: "boolean", description: "true で自律グラフを止め、false で続ける。動いている仕事は終わりまで進む" },
};

export class Graph {
  private readonly sql: SqlLike;
  private readonly now: () => number;

  constructor(sql: SqlLike, now: () => number) {
    this.sql = sql;
    this.now = now;
    sql.exec(`CREATE TABLE IF NOT EXISTS graph_nodes(key TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      state TEXT NOT NULL, weight REAL NOT NULL, plan TEXT NOT NULL, result TEXT NOT NULL DEFAULT '{}', task TEXT, tries INTEGER NOT NULL DEFAULT 0,
      ran INTEGER NOT NULL DEFAULT 0, woke INTEGER NOT NULL DEFAULT 0, idle INTEGER NOT NULL DEFAULT 0,
      note TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL)`);
    sql.exec("CREATE TABLE IF NOT EXISTS graph_edges(src TEXT NOT NULL, rel TEXT NOT NULL, dst TEXT NOT NULL, pass TEXT, PRIMARY KEY(src,rel,dst))");
  }
  private rows(where: string, ...args: unknown[]): Node[] {
    return (this.sql.exec(`SELECT * FROM graph_nodes WHERE ${where}`, ...args).toArray() as unknown as Row[])
      .map((r) => ({ ...r, plan: JSON.parse(r.plan) as Plan, result: JSON.parse(r.result) as Result }));
  }
  get(k: string): Node | undefined { return this.rows("key=?", k)[0]; }
  running() { return this.rows("state='running' ORDER BY updated"); }
  /** この点の終わりを待っている点と、渡す物の形。 */
  next(k: string) { return this.sql.exec("SELECT n.title,e.pass FROM graph_edges e JOIN graph_nodes n ON n.key=e.src WHERE e.dst=? AND e.rel='after' AND n.state='open' AND json_extract(n.plan,'$.program') IS NULL LIMIT 5", k).toArray() as { title: string; pass: string | null }[]; }
  /** 出せる仕事。先に要る仕事が全部終わっているものを、重い順に。 */
  ready() {
    return this.rows(`kind='work' AND state='open' AND json_extract(plan,'$.every') IS NULL AND json_extract(plan,'$.program') IS NULL AND NOT EXISTS (SELECT 1 FROM graph_edges e LEFT JOIN graph_nodes b ON b.key=e.dst
      WHERE e.src=graph_nodes.key AND e.rel='after' AND coalesce(b.state,'done') NOT IN ('done','used')) ORDER BY weight DESC, created, rowid`);
  }
  /** 進めてよい、何度も進む点。戻る線の元のどれかが変わっていれば短い間、持ち主の一言ならすぐ。 */
  due(): Node[] {
    const now = this.now();
    return this.rows("kind='work' AND state='open' AND json_extract(plan,'$.every') IS NOT NULL ORDER BY weight DESC, ran").filter((n) => {
      const { minutes, max } = n.plan.every!, woke = this.rows("woke>? AND key IN (SELECT src FROM graph_edges WHERE rel='again' AND dst=?)", n.ran, n.key);
      return !n.ran || woke.some((w) => w.kind === "steer") || now >= n.ran + MIN * (woke.length ? Math.min(max, minutes * 2 ** n.idle) : max);
    });
  }
  wake(k: string) { this.sql.exec("UPDATE graph_nodes SET woke=? WHERE key=?", this.now() + 1, k); }
  /** 近くの学び: 同じ目的か、同じリポジトリのもの。 */
  lessons(n: Node): Node[] {
    return this.rows(`kind='lesson' AND state='open' AND (json_extract(plan,'$.repo')=? OR key IN (SELECT l.src FROM graph_edges l JOIN graph_edges m ON m.dst=l.dst AND m.rel='for'
      WHERE l.rel='for' AND m.src=?)) ORDER BY weight DESC, updated DESC LIMIT 5`, n.plan.repo ?? null, n.key);
  }
  /** 上限で止まった仕事を、調べてから直す枝に 1 度だけ移す。分かったことは点に残り、次の担当に渡る。 */
  branch(n: Node, result: Result) {
    this.sql.exec("UPDATE graph_nodes SET state='open',plan=json_set(plan,'$.template','investigate'),result=?,note='上限で止まったので、調べてから直す形に変えた',updated=? WHERE key=?", JSON.stringify(result), this.now(), n.key);
  }
  links(k: string, rel: string): string[] {
    return this.sql.exec("SELECT dst FROM graph_edges WHERE src=? AND rel=? ORDER BY rowid", k, rel).toArray().map((r) => r.dst as string);
  }

  /** 変えた点を返す。悪い所があれば、何も変えずに全部返して断る。 */
  edit(a: { add?: Add[]; set?: Change[]; by?: "agent" | "program" }, owner = false): Node[] {
    const add = a.add ?? [], set = a.set ?? [], bad: string[] = [], fresh = new Set(add.map((n) => n.key));
    const kindOf = (k: string) => add.find((n) => n.key === k)?.kind ?? this.get(k)?.kind;
    if (fresh.size !== add.length) bad.push("同じ key を 2 回足している");
    for (const n of add) {
      const old = this.get(n.key);
      if (old && old.kind !== n.kind) bad.push(`${n.key}: もう ${old.kind} として使っている key`);
      if (old?.state === "running") bad.push(`${n.key}: 動いている仕事は書き換えられない (止めるなら set で dropped)`);
      if (n.kind === "work") {
        if (!old && !n.for?.length) bad.push(`${n.key}: 何のための仕事か (for) が無い`);
        if (!owner && (n.fixed || n.tools || n.program)) bad.push(`${n.key}: tools と program は持ち主の設定だけ`);
        if (!n.body && !old) bad.push(`${n.key}: body が無い`);
        if (!(n.checks ?? old?.plan.checks)?.length && n.area === undefined && !n.every && !n.program && n.template !== "look") bad.push(`${n.key}: 合格条件 (checks) が無い`);
        if (n.checks && new Set(n.checks.map((c) => c.id)).size !== n.checks.length) bad.push(`${n.key}: 条件の id が重なる`);
        const same = !old && a.by && this.rows("kind='work' AND replace(lower(title),' ','')=? AND coalesce(json_extract(plan,'$.repo'),'')=? LIMIT 1", n.title.toLowerCase().replaceAll(" ", ""), n.repo ?? "")[0];
        if (same) bad.push(`${n.key}: 同じ仕事が ${same.key} (${same.state}) にある`);
        if (old?.state === "failed" && a.by && (!n.body || n.body === old.body) && (n.template ?? "") === (old.plan.template ?? "")) bad.push(`${n.key}: 失敗したときと同じ形。body か template を変えるか、分ける`);
        if (n.checks && (n.every || n.template === "look")) bad.push(`${n.key}: 調べるだけの仕事と、何度も進める点に checks は付けない`);
      } else if (n.after || n.again || n.checks || n.template || n.area || n.every || n.skills || n.loop) bad.push(`${n.key}: after・again・checks・template・skills・loop・every・area は work だけ`);
      for (const k of n.for ?? []) if (!kindOf(k)) bad.push(`${n.key}: for の ${k} がグラフに無い`);
      for (const { key: k } of n.after ?? []) if (kindOf(k) !== "work") bad.push(`${n.key}: after の ${k} という仕事が無い`);
      for (const k of n.again ?? []) if (!(add.find((x) => x.key === k) ?? this.get(k)?.plan)?.every) bad.push(`${n.key}: again の ${k} は、every の付いた仕事ではない`);
    }
    if (a.by) for (const { key: k } of [...add, ...set]) if (["goal", "steer"].includes(kindOf(k) ?? "") || (this.get(k)?.plan.fixed && !(a.by === "program" && this.get(k)?.plan.program))) bad.push(`${k}: 目標と一言は持ち主だけが変える`);
    for (const s of set) {
      const old = this.get(s.key);
      if (!old && !fresh.has(s.key)) bad.push(`${s.key} がグラフに無い`);
      if (old?.state === "running" && (s.state ? s.state !== "dropped" : s.body || s.title)) bad.push(`${s.key}: 動いている仕事は dropped (止める) だけ`);
    }
    // 先に要る仕事が輪になると、どれも始まらない。
    const after = (k: string) => add.find((n) => n.key === k)?.after?.map((e) => e.key) ?? this.links(k, "after");
    const loops = (k: string, path: string[]): boolean => path.includes(k) || after(k).some((n) => loops(n, [...path, k]));
    for (const n of add) if (n.after?.length && !bad.length && loops(n.key, [])) bad.push(`${n.key}: after が輪になっている`);
    for (const k of KINDS) {
      const open = Number(this.sql.exec("SELECT count(*) AS n FROM graph_nodes WHERE kind=? AND state IN ('open','running','ask')", k).toArray()[0]!.n);
      if (add.some((n) => n.kind === k) && open + add.filter((n) => n.kind === k && !this.get(n.key)).length > MAX_OPEN[k]) bad.push(`${k} は ${MAX_OPEN[k]} 件まで。要らないものを dropped にするか、まとめる`);
    }
    if (bad.length) throw Error(`何も変えていない: ${bad.slice(0, 8).join(" / ")}`);

    const now = this.now(), next = (area?: string) => this.rows("json_extract(plan,'$.program') IS NOT NULL AND json_extract(plan,'$.area')=?", area ?? null), back = this.rows("json_extract(plan,'$.fixed')=1 AND json_extract(plan,'$.every') IS NOT NULL").map((n) => n.key);
    for (const n of add) {
      const old = this.get(n.key), { key: k, kind, title, body, weight: w, for: why, after: first, again, ...plan } = n;
      // 同じ気づきがまた来ただけなら、やめた・手を打った印は変えない。仕事は、直したらまた待ちに戻す。
      const state = old && kind !== "work" ? old.state : "open";
      this.sql.exec(`INSERT INTO graph_nodes(key,kind,title,body,state,weight,plan,created,updated) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(key) DO UPDATE SET title=excluded.title,body=excluded.body,state=excluded.state,weight=excluded.weight,plan=excluded.plan,updated=excluded.updated`,
        k, kind, title, body ?? old?.body ?? "", state, w ?? old?.weight ?? 5, JSON.stringify({ ...old?.plan, ...plan }), now, now);
      for (const [rel, list] of [["for", why], ["after", first], ["again", again]] as const) if (list) {
        this.sql.exec("DELETE FROM graph_edges WHERE src=? AND rel=?", k, rel);
        for (const e of list) this.sql.exec("INSERT OR REPLACE INTO graph_edges VALUES(?,?,?,?)", k, rel, typeof e === "string" ? e : e.key, typeof e === "string" ? null : e.pass);
      }
      // 受付の直しは、できたら、それを確かめて入れるプログラムの点に渡る。
      if (kind === "work" && !plan.program) for (const p of next(plan.area)) this.sql.exec("INSERT OR REPLACE INTO graph_edges VALUES(?,'after',?,?)", p.key, k, "確かめの通った枝のコミット");
      // どの点も、変わったら考える点に戻る。担当やプログラムが書いた分は、それだけでは戻る理由にしない。
      if (kind !== "goal" && kind !== "lesson" && !plan.program) for (const dst of back) if (dst !== k) this.sql.exec("INSERT OR IGNORE INTO graph_edges VALUES(?,'again',?,NULL)", k, dst);
    }
    for (const s of set) this.sql.exec(`UPDATE graph_nodes SET state=coalesce(?,state),weight=coalesce(?,weight),title=coalesce(?,title),body=coalesce(?,body),
      note=coalesce(?,note),updated=? WHERE key=?`, s.state ?? null, s.weight ?? null, s.title ?? null, s.body ?? null, s.note ?? null, now, s.key);
    if (!a.by) for (const k of new Set([...fresh, ...set.map((s) => s.key)])) this.wake(k);
    return [...new Set([...fresh, ...set.map((s) => s.key)])].map((k) => this.get(k)!);
  }
  start(k: string, task: string) { this.sql.exec("UPDATE graph_nodes SET state='running',task=?,tries=tries+1,note=NULL,ran=?,updated=? WHERE key=?", task, this.now(), this.now(), k); }
  /** 仕事が終わった。何度も進む点は待ちに戻り、何か生まれたかで次の間が決まる。 */
  end(n: Node, state: State, result: Result) {
    const born = Number(this.sql.exec("SELECT count(*) AS n FROM graph_nodes WHERE kind='work' AND created>=? AND key!=?", n.ran, n.key).toArray()[0]!.n);
    this.sql.exec("UPDATE graph_nodes SET state=?,result=?,idle=?,updated=? WHERE key=?", n.plan.every ? "open" : state, JSON.stringify(result), born ? 0 : Math.min(8, n.idle + 1), this.now(), n.key);
    if (!n.plan.every) this.wake(n.key);
  }
  prune() {
    this.sql.exec("DELETE FROM graph_nodes WHERE updated<? AND (state IN ('used','dropped','failed') OR (state='done' AND kind!='goal'))", this.now() - KEEP_MS);
    this.sql.exec("DELETE FROM graph_edges WHERE src NOT IN (SELECT key FROM graph_nodes) OR dst NOT IN (SELECT key FROM graph_nodes)");
  }

  // ---- 読む ----
  private brief(n: Node, full = false) {
    const day = (t: number) => new Date(t).toISOString().slice(0, 16) + "Z", cut = (s: string | undefined | null, m: number) => s && (full || s.length <= m ? s : s.slice(0, m).toWellFormed() + "…");
    const why = this.links(n.key, "for"), first = this.links(n.key, "after"), { checks, fixed: _, tools: __, ...plan } = n.plan, r = n.result;
    return {
      key: n.key, title: n.title, state: n.state, weight: n.weight, ...(n.body ? { body: cut(n.body, 400) } : {}), ...(why.length ? { for: why } : {}), ...(first.length ? { after: first } : {}),
      ...plan, ...(full && checks ? { checks } : {}), ...(n.tries ? { tries: n.tries } : {}), ...(n.task && (full || n.state === "running") ? { taskId: n.task } : {}), ...(n.note ? { note: cut(n.note, 200) } : {}),
      ...(r.stopped ? { stopped: r.stopped } : {}), ...(r.question ? { question: r.question } : {}), ...(r.findings || r.summary ? { result: cut(r.findings ?? r.summary, 400) } : {}), ...(r.artifacts?.length ? { artifacts: r.artifacts } : {}),
      updated: day(n.updated),
    };
  }
  /** 1 つの点の全部と、つながる点。 */
  one(k: string) {
    const n = this.get(k);
    if (!n) throw Error(`${k} がグラフに無い`);
    const near = this.sql.exec("SELECT src,rel,dst,pass FROM graph_edges WHERE src=? OR dst=?", k, k).toArray().map(({ src, rel, dst, pass }) => ({ src, rel, dst, pass }) as { src: string; rel: string; dst: string; pass: string | null }).map(({ pass, ...e }) => ({ ...e, ...(pass ? { pass } : {}) }));
    return { ...this.brief(n, true), kind: n.kind, near };
  }
  read(f: { area?: string; state?: string } = {}) {
    if (f.area || f.state) return { nodes: this.rows("(? IS NULL OR json_extract(plan,'$.area')=?) AND (? IS NULL OR state=?) ORDER BY updated LIMIT 50", f.area ?? null, f.area ?? null, f.state ?? null, f.state ?? null).map((n) => this.brief(n, true)) };
    const list = (where: string, limit: number) => this.rows(`${where} LIMIT ${limit}`).map((n) => this.brief(n));
    return {
      steers: list("kind='steer' AND state='open' ORDER BY weight DESC, created DESC", 30),
      goals: list("kind='goal' AND state='open' ORDER BY weight DESC, created, rowid", 12),
      running: list("state='running' ORDER BY updated", 10),
      recurring: list("kind='work' AND state='open' AND json_extract(plan,'$.every') IS NOT NULL ORDER BY key", 10),
      programs: list("json_extract(plan,'$.program') IS NOT NULL ORDER BY key", 10),
      next: list("kind='work' AND state='open' AND json_extract(plan,'$.every') IS NULL AND json_extract(plan,'$.program') IS NULL ORDER BY weight DESC, created, rowid", 20),
      // 持ち主が決めるもの: 聞いていることと、できあがってまだ取り込んでいない枝。
      forOwner: list("state='ask' OR (kind='work' AND state='done' AND json_array_length(coalesce(json_extract(result,'$.artifacts'),'[]'))>0 AND json_extract(plan,'$.area') IS NULL) ORDER BY weight DESC, updated DESC", 30),
      signals: list("kind='signal' AND state='open' ORDER BY weight DESC, updated DESC", 25),
      ended: list("kind='work' AND state IN ('done','failed','used','dropped') ORDER BY updated DESC", 15),
      lessons: list("kind='lesson' AND state='open' ORDER BY weight DESC, updated DESC", 30),
    };
  }
}
