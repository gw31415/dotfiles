// 依頼の流れ。段階と、結果ごとの次の行き先の組。ひな形から作るか、依頼ごとに組む。
// 動かす前に check で全部の道を調べ、実行中は表に無い組み合わせを断る (思わぬ結果を完了とみなさない)。
// 回数・時間・枝の数の上限は caps.ts にあり、流れの側からは変えられない。
import { MAX_BRANCHES, MAX_STAGES, SPARE } from "./caps.ts";
import { skillsSchema } from "./progress.ts";
import type { JsonSchema } from "./schema.ts";

/**
 * investigate: 変更を残さず調べ、findings を出す。work: 成果物を作り、条件の証拠を出す。verify: 作っていない別の担当が確かめる。
 * review: 出し手が確かめる。parallel: 枝を同時に調べさせる。merge: 全部の枝の結果を 1 人で突き合わせる。
 * recruit: 用件を読み、要る専門家をその場で決める。次は枝を書かない parallel で、決めた専門家が枝になる。
 */
export const KINDS = ["investigate", "work", "verify", "review", "parallel", "merge", "recruit"] as const;
export type Kind = (typeof KINDS)[number];
export interface Branch { id: string; do?: string; capability?: string; optional?: boolean; skills?: string[] }
/** recruit の担当が決めた専門家。枝と違い、互いの途中の記録が見える。 */
export interface Expert extends Branch { role: string; do: string }
export interface Stage {
  id: string; kind: Kind; do?: string; capability?: string;
  /** この段階だけで使うスキル。依頼の skills に足す。 */
  skills?: string[];
  /** work が証拠を出す・verify と review が確かめる条件。省くと全部。 */
  checks?: string[];
  branches?: Branch[];
  next: Record<string, string>;
}
export interface Flow { start: string; stages: Stage[] }

/** 同じ段階の次の担当に渡す終わり方。流れには書かない。 */
export const RETRY = ["handoff", "failed", "timeout", "interrupted", "limited", "expired"] as const;
const ENDS = ["done", "failed", "asking"];
/** 流れに書けない結果の名前 (受付が使う)。 */
const RESERVED = new Set<string>([...RETRY, ...ENDS, "missing_input", "answered", "exhausted", "waiting", "working", "parallel", "cancelled"]);
const NAME = "^[a-z][a-z0-9_-]{0,39}$";

const text = (maxLength: number, description: string): JsonSchema => ({ type: "string", minLength: 1, maxLength, description });
const id: JsonSchema = { type: "string", pattern: NAME, maxLength: 40 };
const common = { id, do: text(1000, "この段階ですること・出すもの"), capability: text(80, "担当を絞る。省くと依頼の capability"), skills: skillsSchema };
export const flowSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["start", "stages"],
  description: "依頼に合わせて組む流れ。ひな形で足りるなら省く。登録のときに全部の道を検査し、悪ければ場所を返して断る",
  properties: {
    start: { ...id, description: "最初の段階の id" },
    stages: {
      type: "array", maxItems: MAX_STAGES, items: {
        type: "object", additionalProperties: false, required: ["id", "kind", "next"],
        properties: {
          ...common,
          kind: { type: "string", enum: KINDS, description: "investigate 調べるだけ・work 作る・verify 別の担当が確かめる・review 出し手が確かめる・parallel 枝を同時に調べる・merge 枝の結果を突き合わせる・recruit 要る専門家をその場で決める" },
          checks: { type: "array", maxItems: 12, items: id, description: "work・verify・review が受け持つ条件の id。省くと全部" },
          branches: { type: "array", maxItems: MAX_BRANCHES, description: "parallel の枝。どれも調べるだけで、互いの結果は見えない。optional は失敗しても合流を待たせない。recruit の次の parallel には書かない (決めた専門家が枝になる)",
            items: { type: "object", additionalProperties: false, required: ["id"], properties: { ...common, optional: { type: "boolean" } } } },
          next: {
            type: "array", maxItems: 12,
            description: "結果ごとの行き先。investigate・work・merge・parallel・recruit は ready、verify・review は passed と wrong が必ず要る。" +
              "investigate・work・merge・recruit には自分で決めた名前 (conflict など) も足せる。verify・review の wrong:<条件の id> は、違ったのがその条件だけのときの行き先。" +
              "stuck は前進が無いか戻る回数を使い切ったときの行き先 (省くと failed)。to は段階の id か done・failed・asking (出し手に聞く)",
            items: { type: "object", additionalProperties: false, required: ["on", "to"],
              properties: { on: { type: "string", pattern: "^[a-z][a-z0-9_-]{0,39}(:[a-z][a-z0-9_-]{0,39})?$", maxLength: 81 }, to: id } },
          },
        },
      },
    },
  },
};
export const expertsSchema: JsonSchema = {
  type: "array", maxItems: MAX_BRANCHES, description: "recruit の段階で決めた専門家 2 人以上。見方が重ならないように選ぶ",
  items: { type: "object", additionalProperties: false, required: ["id", "role", "do"], properties: {
    id, role: text(300, "何の専門家で、何を疑い、どう確かめるか"), do: text(1000, "この専門家が突き止めること・出すもの"),
    capability: text(80, "ふつうは省く (空いている担当が受け持つ)"), skills: skillsSchema, optional: { type: "boolean" } } },
};
/** 専門家の決め方の悪い所。known は取れる担当のいる capability。 */
export function checkExperts(experts: Expert[], known: readonly string[]): string[] {
  const bad: string[] = [], ids = experts.map((e) => e.id);
  if (experts.length < 2) bad.push("専門家は 2 人以上");
  if (new Set(ids).size !== ids.length) bad.push("同じ id が 2 つある");
  if (experts.every((e) => e.optional)) bad.push("全員が optional だと、何も無くても合流する");
  for (const e of experts) if (e.capability && !known.includes(e.capability)) bad.push(`${e.id}: ${e.capability} を取れる担当がいない (${known.join("・")})`);
  return bad;
}
/** 道具の引数の形 (next が配列) から、中で使う形にする。 */
export function parse(input: unknown): Flow {
  const f = input as { start: string; stages: (Omit<Stage, "next"> & { next: { on: string; to: string }[] })[] };
  return { start: f.start, stages: f.stages.map((s) => {
    if (new Set(s.next.map((n) => n.on)).size !== s.next.length) throw Error(`invalid flow: ${s.id}: 同じ結果の行き先が 2 つある`);
    return { ...s, next: Object.fromEntries(s.next.map((n) => [n.on, n.to])) };
  }) };
}

// ---- ひな形 ----
export type Verify = "none" | "submitter" | "other";
export const TEMPLATES = ["standard", "investigate", "compare", "team", "look"] as const;
export interface Plan { capability?: string; verify?: Verify; verifyCapability?: string; template?: (typeof TEMPLATES)[number]; checks?: unknown[] }
/**
 * standard: 作る → 確かめる。investigate: 調べる → 作る → 確かめる。look: 調べるだけで終わる。compare: GPT と GLM が別々に調べ、突き合わせてから作る。
 * team: 用件に要る専門家を決める → 専門家が知らせ合いながら調べる → 突き合わせる (足りなければ別の専門家を呼ぶ) → 作る → 確かめる。
 */
export function template(p: Plan): Flow {
  const verify = p.checks ? p.verify ?? "submitter" : "none", anyone = p.capability === SPARE ? SPARE : "general", stages: Stage[] = [];
  if (p.template === "look") return { start: "look", stages: [{ id: "look", kind: "investigate", next: { ready: "done" } }] };
  if (p.template === "compare") stages.push(
    { id: "look", kind: "parallel", branches: anyone === SPARE ? [{ id: "one" }, { id: "two" }] : [{ id: "gpt", capability: "gpt" }, { id: "glm", capability: "glm" }], next: { ready: "merge" } },
    { id: "merge", kind: "merge", capability: anyone, do: "食い違いは実物で確かめて決める。確かめても決まらなければ conflict にし、question に出し手へ聞くことを書く。", next: { ready: "work", conflict: "asking" } });
  else if (p.template === "team") stages.push(
    { id: "recruit", kind: "recruit", next: { ready: "team" } },
    { id: "team", kind: "parallel", next: { ready: "merge" } },
    { id: "merge", kind: "merge", capability: anyone, do: "食い違いは実物で確かめて決める。決めるのに別の専門家が要るなら more にし、何が足りないかを findings に書く。", next: { ready: "work", more: "recruit", stuck: "work" } });
  else if (p.template === "investigate") stages.push({ id: "investigate", kind: "investigate", next: { ready: "work" } });
  // 誰も待っていない仕事には、やる意味が無いと分かったときの出口を付ける。無いと、できないまま何度も渡し直される。
  stages.push({ id: "work", kind: "work", next: { ...(anyone === SPARE ? { moot: "failed" } : {}), ready: verify === "none" ? "done" : verify === "other" ? "verify" : "review" } });
  if (verify === "other") stages.push({ id: "verify", kind: "verify", ...(p.verifyCapability ? { capability: p.verifyCapability } : {}), next: { passed: "done", wrong: "work" } });
  if (verify === "submitter") stages.push({ id: "review", kind: "review", next: { passed: "done", wrong: "work" } });
  return { start: stages[0]!.id, stages };
}

// ---- 読む ----
export const stageOf = (flow: Flow, at: string) => flow.stages.find((s) => s.id === at);
/** 段階が受け持つ条件。 */
export const covers = <T extends { id: string }>(stage: Stage, checks: T[]) => stage.checks ? checks.filter((c) => stage.checks!.includes(c.id)) : checks;
/** 次の行き先。表に無ければ例外。 */
export function next(stage: Stage, outcome: string): string {
  const to = Object.hasOwn(stage.next, outcome) ? stage.next[outcome] : undefined;
  if (!to) throw Error(`unhandled transition: ${stage.id}/${outcome}`);
  return to;
}
/** start からの近さ。前へ進む道は必ず増えるので、増えない道 (戻る道) の回数を数えれば、どの輪も数えられる。 */
export function depths(flow: Flow): Map<string, number> {
  const seen = new Map([[flow.start, 0]]), queue = [flow.start];
  for (const at of queue) for (const to of Object.values(stageOf(flow, at)?.next ?? {})) {
    if (stageOf(flow, to) && !seen.has(to)) { seen.set(to, seen.get(at)! + 1); queue.push(to); }
  }
  return seen;
}
export const goesBack = (flow: Flow, from: string, to: string) => {
  const d = depths(flow);
  return d.has(to) && d.get(to)! <= d.get(from)!;
};

// ---- 登録の検査 ----
/** 悪い所を全部返す (良ければ空)。solo は 1 つの担当だけが持つ capability。 */
export function check(flow: Flow, o: { checks: string[]; capability: string; solo?: ReadonlySet<string>; trusted?: boolean }): string[] {
  const bad: string[] = [], { stages } = flow, ids = new Set(stages.map((s) => s.id));
  const names = [...stages.map((s) => s.id), ...stages.flatMap((s) => s.branches?.map((b) => b.id) ?? [])];
  for (const n of new Set(names)) {
    if (names.filter((x) => x === n).length > 1) bad.push(`${n}: 同じ id が 2 つある`);
    if (RESERVED.has(n)) bad.push(`${n}: 段階や枝の id に使えない名前`);
  }
  if (!ids.has(flow.start)) bad.push(`start: ${flow.start} という段階が無い`);
  if (stages.flatMap((s) => s.branches ?? []).length > MAX_BRANCHES) bad.push(`枝は全部で ${MAX_BRANCHES} 本まで`);
  const before = (to: string) => stages.filter((s) => Object.values(s.next).includes(to));
  for (const s of stages) {
    const confirms = s.kind === "verify" || s.kind === "review", on = Object.keys(s.next);
    for (const need of confirms ? ["passed", "wrong"] : ["ready"]) if (!s.next[need]) bad.push(`${s.id}: 結果 ${need} の行き先が無い`);
    for (const k of on) {
      const [name, only] = k.split(":") as [string, string?], to = s.next[k]!;
      if (!ids.has(to) && !ENDS.includes(to)) bad.push(`${s.id}: ${k} の行き先 ${to} という段階が無い`);
      if (only !== undefined ? name !== "wrong" || !confirms || !covers(s, o.checks.map((id) => ({ id }))).some((c) => c.id === only)
        : name !== "stuck" && (confirms ? !["passed", "wrong"].includes(name) : s.kind === "parallel" ? name !== "ready" : ["passed", "wrong"].includes(name) || RESERVED.has(name)))
        bad.push(`${s.id}: ${k} という結果は ${s.kind} の段階では使えない`);
      if (to === "asking" && (confirms || s.kind === "parallel" || name === "stuck" || name === "ready")) bad.push(`${s.id}: ${k} から asking には行けない (自分で決めた結果だけ)`);
      if (name === "wrong" && ["verify", "review", "parallel"].includes(stageOf(flow, to)?.kind ?? "")) bad.push(`${s.id}: ${k} は、直す段階に戻す (${to} では直らない)`);
    }
    for (const c of s.checks ?? []) if (!o.checks.includes(c)) bad.push(`${s.id}: 条件 ${c} は依頼に無い`);
    if (s.checks && !confirms && s.kind !== "work") bad.push(`${s.id}: ${s.kind} は条件を受け持てない (出すものは do に書く)`);
    if (confirms && !covers(s, o.checks.map((id) => ({ id }))).length) bad.push(`${s.id}: 確かめる条件が無い (依頼に checks を付ける)`);
    if (s.kind === "review" && s.capability) bad.push(`${s.id}: review は出し手がするので capability を付けない`);
    const open = s.kind === "parallel" && !s.branches;
    if (s.kind !== "parallel" && s.branches) bad.push(`${s.id}: branches は parallel だけに付ける`);
    if (open && (flow.start === s.id || before(s.id).some((b) => b.kind !== "recruit" || b.next.ready !== s.id))) bad.push(`${s.id}: branches を省けるのは、recruit の ready からだけ着く parallel`);
    if (s.kind === "recruit" && s.next.ready && (stageOf(flow, s.next.ready)?.kind !== "parallel" || stageOf(flow, s.next.ready)!.branches)) bad.push(`${s.id}: ready の次は、branches を書かない parallel にする`);
    if (s.kind === "parallel") {
      if (!open && (s.branches?.length ?? 0) < 2) bad.push(`${s.id}: 枝は 2 本以上`);
      if (s.branches?.every((b) => b.optional)) bad.push(`${s.id}: 全部の枝が optional だと、何も無くても合流する`);
      if (ids.has(s.next.ready ?? "") && stageOf(flow, s.next.ready!)!.kind !== "merge") bad.push(`${s.id}: 枝の後は merge の段階で突き合わせる`);
      if (s.capability) bad.push(`${s.id}: capability は枝ごとに書く`);
    }
  }
  if (bad.length) return bad; // ここから先は、つながりの正しい流れだけを調べられる

  const reach = depths(flow);
  for (const s of stages) if (!reach.has(s.id)) bad.push(`${s.id}: どこからも着けない`);
  const finishes = new Set(["done"]);
  for (let grew = true; grew;) {
    grew = false;
    for (const s of stages) if (!finishes.has(s.id) && Object.values(s.next).some((to) => finishes.has(to))) { finishes.add(s.id); grew = true; }
  }
  for (const s of stages) if (!finishes.has(s.id)) bad.push(`${s.id}: ここからは done に着けない`);
  for (const s of stages) {
    if (s.next.stuck && goesBack(flow, s.id, s.next.stuck)) bad.push(`${s.id}: stuck は前の段階に戻せない (終わらなくなる)`);
  }
  if (bad.length) return bad;

  // 道ごとに「最後に作ってから確かめた条件」「作った段階」「枝を通ったか」を流し、合わさる所では少ないほうを取る。
  type Facts = { verified: Set<string>; joined: boolean };
  const facts = new Map<string, Facts>([[flow.start, { verified: new Set(), joined: false }]]), queue = [flow.start];
  const all = o.checks.map((id) => ({ id }));
  for (let i = 0; i < queue.length; i++) {
    const s = stageOf(flow, queue[i]!);
    if (!s) continue;
    const at = facts.get(s.id)!;
    for (const [k, to] of Object.entries(s.next)) {
      const out: Facts = { verified: new Set(s.kind === "verify" || s.kind === "review"
        ? k === "passed" ? [...at.verified, ...covers(s, all).map((c) => c.id)] : k === "stuck" ? at.verified : []
        : s.kind === "work" ? [] : at.verified), joined: at.joined || s.kind === "parallel" };
      const old = facts.get(to);
      const both: Facts = old ? { verified: new Set([...old.verified].filter((c) => out.verified.has(c))), joined: old.joined && out.joined } : out;
      if (!old || both.verified.size !== old.verified.size || both.joined !== old.joined) { facts.set(to, both); queue.push(to); }
    }
  }
  const left = o.checks.filter((c) => !facts.get("done")?.verified.has(c));
  if (left.length && !o.trusted) bad.push(`確かめないまま done に着く道がある (条件 ${left.join(", ")})。作った後に verify か review を必ず通す`);
  for (const s of stages) if (s.kind === "merge" && !facts.get(s.id)!.joined) bad.push(`${s.id}: 枝を通らずに merge に着く道がある`);
  // 1 つの担当しか持たない capability で作り、同じものに確かめさせると、取れる担当がいない。
  const maker = stages.filter((s) => s.kind === "work"), makers = new Set((maker.length ? maker.map((s) => s.capability ?? o.capability)
    : stages.flatMap((s) => s.kind === "parallel" ? (s.branches ?? []).map((b) => b.capability ?? o.capability) : ["investigate", "merge"].includes(s.kind) ? [s.capability ?? o.capability] : [])));
  for (const s of stages) {
    const cap = s.capability ?? o.capability;
    if (s.kind === "verify" && o.solo?.has(cap) && makers.has(cap)) bad.push(`${s.id}: ${cap} が自分の成果を確かめる形になる。capability に別の担当 (oci-git など) を書く`);
  }
  return bad;
}
