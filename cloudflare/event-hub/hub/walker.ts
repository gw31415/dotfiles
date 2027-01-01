// 自律グラフ。頼まれるのを待たず、仕事のグラフ (graph.ts) を進める: 進められる点を、そのコンテキストごと共通の受付に出し、終わり方を点に返す。
// 型どおりの判断 (順番、合流待ち、上限、重複、進みの無さ、別の枝への移り方、次の点に要る情報集め) はモデルを呼ばずにここで決める。
// 「考える」も特別扱いしない。考える点は、ほかの点から again の線が戻ってくる、何度も進む点。
// 出す依頼の capability は SPARE で、受け手は枠が余っているときだけ取る。余りが無ければ、待つだけで何も使わない。
import { SPARE } from "./caps.ts";
import type { HubContext } from "./context.ts";
import { Graph, type Add, type Node, type Plan, type Result } from "./graph.ts";
import type { View } from "./board.ts";

const MIN = 60_000;
const clip = (s: unknown, n: number) => typeof s === "string" && s ? (s.length > n ? s.slice(0, n - 1).toWellFormed() + "…" : s) : undefined;
/** 設定の点が、置いてあるものと違うか。 */
const differs = ({ key: _, kind: __, for: ___, after: ____, again: _____, title, body = "", weight, ...plan }: Add, old: Node) => title !== old.title || body !== old.body || (weight ?? old.weight) !== old.weight
  || Object.entries(plan).some(([k, v]) => JSON.stringify(v) !== JSON.stringify(old.plan[k as keyof Plan]));
const ENDED = ["done", "failed", "cancelled"];

export class Walker {
  readonly graph: Graph;
  private readonly ctx: HubContext;

  constructor(ctx: HubContext) {
    this.ctx = ctx;
    this.graph = new Graph(ctx.sql, ctx.now);
    // 設定の点のうち、fixed は設定のとおりに保つ。ほかは 1 度だけ置き、あとはグラフの側で育てる (やめた目標を置き直さない)。
    for (const n of ctx.config.graph?.nodes ?? []) {
      const old = this.graph.get(n.key);
      if (!old || (n.fixed && old.state !== "running" && differs(n, old))) this.graph.edit({ add: [n] }, true);
    }
  }
  private get paused() { return this.ctx.meta("graph_paused") === "1"; }
  private board() { return this.ctx.board; }

  edit(a: Parameters<Graph["edit"]>[0] & { paused?: boolean }) {
    if (a.by && a.paused !== undefined) throw Error("止める・続けるは持ち主だけ");
    const running = (a.set ?? []).filter((s) => s.state === "dropped").map((s) => this.graph.get(s.key)).filter((n) => n?.state === "running");
    const nodes = a.add?.length || a.set?.length ? this.graph.edit(a) : [];
    for (const n of running) if (n!.task) this.board().cancel(this.ctx.config.graph!.source, n!.task); // やめた仕事は、担当も止める
    if (a.paused !== undefined) this.ctx.setMeta("graph_paused", a.paused ? "1" : "0");
    this.ctx.setMeta("graph_stepped", "0"); // すぐ見に来る
    return { changed: nodes.map((n) => ({ key: n.key, state: n.state })), paused: this.paused };
  }
  read(a: { key?: string; area?: string; state?: string }) {
    if (a.key) return this.graph.one(a.key);
    if (a.area || a.state) return this.graph.read(a);
    return { graph: { paused: this.paused, today: this.today(), ofToday: this.ctx.config.graph?.perDay }, ...this.graph.read() };
  }
  private today() { return Number(this.ctx.q<{ value: number }>("SELECT value FROM stats WHERE day=? AND principal='graph' AND counter='tasks'", this.ctx.day())[0]?.value ?? 0); }
  private task(id: string): View | null {
    try { return this.board().status(this.ctx.config.graph!.source, id); } catch { return null; }
  }

  /** 1 回分進める。何度呼んでも同じところに落ち着く。 */
  step() {
    const conf = this.ctx.config.graph;
    if (!conf) return;
    this.sense();
    this.settle();
    if (this.paused) return;
    let running = this.graph.running().length;
    const room = () => running < conf.parallel && this.today() < conf.perDay;
    // 決まっている仕事が先。手が空いたら、何度も進む点 (考える、見張る) を進める。
    for (const pick of [() => this.graph.ready(), () => this.graph.due()]) if (room()) for (const n of pick()) { if (!room()) break; if (this.act(n)) running++; }
  }
  /** 受付でうまくいかなかった依頼を、気づきにする。グラフから出した依頼は、終わり方が点に返る。 */
  private sense() {
    const { troubles } = this.board(), fresh = troubles.fresh("graph:");
    for (const { id, ...t } of fresh.length ? troubles.list(fresh) : []) {
      this.graph.edit({ add: [{ key: `trouble-${id.slice(5, 17)}`, kind: "signal", title: `うまくいかなかった依頼 (${t.category}・${t.state}${t.stopped ? "・" + t.stopped : ""})`,
        body: clip(JSON.stringify(t), 2400)!, weight: 6, ...(this.graph.get("harness") ? { for: ["harness"] } : {}) }] });
    }
    if (fresh.length) troubles.see(fresh);
  }
  private settle() {
    for (const n of this.graph.running()) {
      const v = n.task ? this.task(n.task) : null, ended = !v || ENDED.includes(v.state);
      if (!ended && v.state !== "asking" && v.state !== "review") continue;
      const data = v?.data as { summary?: string; stopped?: string } | null | undefined;
      const result: Result = { ...(clip(v?.findings, 1500) ? { findings: clip(v!.findings, 1500)! } : {}), ...(clip(data?.summary, 800) ? { summary: clip(data!.summary, 800)! } : {}),
        ...(Array.isArray(v?.artifacts) ? { artifacts: v.artifacts as Result["artifacts"] & object } : {}), ...(data?.stopped ? { stopped: data.stopped } : {}), ...(v?.question ? { question: v.question } : {}) };
      if (!ended) this.board().cancel(this.ctx.config.graph!.source, n.task!);
      if (v?.state === "failed" && result.stopped && !n.plan.template && !n.plan.every) this.graph.branch(n, result);
      else this.graph.end(n, v?.state === "done" ? "done" : ended ? "failed" : "ask", result);
    }
    this.graph.prune();
  }
  /** 点と、つながる線から依頼を組み立てて出す。 */
  private act(n: Node): boolean {
    const conf = this.ctx.config.graph!, { repo, checks = [], template, skills = [], tools, every, loop: own } = n.plan, area = n.plan.area ? conf.areas[n.plan.area] : undefined;
    const ends = (rel: string) => this.graph.links(n.key, rel).map((k) => this.graph.get(k)).filter((x) => x !== undefined);
    const lessons = this.graph.lessons(n), to = this.graph.next(n.key), got = new Map(this.graph.one(n.key).near.filter((e) => e.src === n.key && e.rel === "after").map((e) => [e.dst, e.pass])), from = ends("after").map((x) => `- ${x.title}${got.get(x.key) ? ` (受け取る物: ${got.get(x.key)})` : ""}: ${clip(x.result.findings ?? x.result.summary, 600) ?? x.state}${x.result.artifacts?.map((a) => ` (${a.repo} ${a.commit.slice(0, 12)})`).join("") ?? ""}`);
    const tail = [repo ? `対象: ${repo}` : "", ends("for").length ? `何のため:\n${ends("for").map((x) => `- ${x.title}`).join("\n")}` : "", from.length ? `先に終わった仕事の結果:\n${from.join("\n")}` : "",
      n.tries && !every && (n.result.findings ?? n.result.summary) ? `前に試して止まったところ (${n.result.stopped ?? "失敗"}):\n${clip(n.result.findings ?? n.result.summary, 800)}` : "",
      to.length ? `終わったら次に渡す物 (findings に、この形で書く):\n${to.map((e) => `- ${e.title} へ: ${e.pass}`).join("\n")}` : "",
      !tools && lessons.length ? `これまでの学び:\n${lessons.map((l) => `- ${clip(l.body || l.title, 200)}`).join("\n")}` : ""].filter(Boolean).join("\n\n");
    const look = !!every || template === "look", all = [...checks, ...(area?.checks ?? [])].slice(0, 12);
    try {
      const { taskId } = this.board().submit(conf.source, {
        key: `graph:${n.key}:${n.tries + 1}`, title: n.title, capability: SPARE, category: look ? "research" : area ? "refactor" : "other", minutes: own?.minutes ?? 120, ...(own?.turns ? { turns: own.turns } : {}),
        body: [clip(n.body, 3990 - tail.length), tail].filter(Boolean).join("\n\n"), skills: [...new Set([...(tools ? [] : conf.skills), ...skills, ...(area?.skills ?? [])])].slice(0, 6), ...(tools ? { tools } : {}),
        ...(look ? { template: "look" } : { checks: all, verify: "other", verifyCapability: SPARE, ...(template && template !== "standard" ? { template } : {}) }),
      });
      this.ctx.q(`INSERT INTO stats (day,principal,counter,value) VALUES (?,'graph','tasks',1) ON CONFLICT(day,principal,counter) DO UPDATE SET value=value+1`, this.ctx.day());
      this.graph.start(n.key, taskId);
      return true;
    } catch (e) { // 出せない形の点で、ほかを止めない
      this.graph.end({ ...n, ran: this.ctx.now() }, "failed", { summary: `出せなかった: ${clip((e as Error).message, 500)}` });
      return false;
    }
  }
  /** 次に見に来る時刻。 */
  due(): number | null {
    return this.ctx.config.graph ? Number(this.ctx.meta("graph_stepped") ?? 0) + (this.graph.running().length ? MIN : 5 * MIN) : null;
  }
  run() {
    if (!this.ctx.config.graph || this.due()! > this.ctx.now()) return;
    this.ctx.setMeta("graph_stepped", String(this.ctx.now()));
    this.step();
  }
}
