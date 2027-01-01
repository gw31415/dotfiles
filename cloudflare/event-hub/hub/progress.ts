// 依頼の途中の記録。会話ではなく、次の担当の行動を変える事実だけを置く。
import type { Expert, Flow } from "./flow.ts";
import type { JsonSchema } from "./schema.ts";

export interface Check { id: string; text: string }
export interface Evidence { ok: boolean; evidence: string; by: string; at: number }
export interface Artifact { repo: string; branch?: string; commit: string }
export interface Progress {
  /** 作業した担当の証拠と、確かめた担当の証拠。 */
  claimed: Record<string, Evidence>;
  verified: Record<string, Evidence>;
  artifacts: Artifact[];
  findings?: string;
  decisions: string[];
  /** 試して違うと分かったこと。次の試行で繰り返さない。 */
  ruledOut: string[];
  /** 仲間の専門家に知らせること・聞くこと。 */
  notes: string[];
  next?: string;
  question?: string;
  answers: { question: string; answer: string }[];
  /** 合流した枝の結果。 */
  branches: Record<string, BranchResult>;
  /** recruit の担当が決めた、次の枝になる専門家。 */
  experts?: Expert[];
  /** 担当が出した、残りの流れの案 (出し手が認めたら差し替わる)。 */
  proposal?: { flow: Flow; reason: string };
}
export interface BranchResult { agent: string | null; role?: string; findings?: string; notes?: string[]; artifacts?: Artifact[]; failed?: string }
export const empty = (): Progress => ({ claimed: {}, verified: {}, artifacts: [], decisions: [], ruledOut: [], notes: [], answers: [], branches: {} });

const text = (maxLength: number, description?: string): JsonSchema => ({ type: "string", minLength: 1, maxLength, ...(description ? { description } : {}) });
const list = (description: string): JsonSchema => ({ type: "array", maxItems: 10, items: text(300), description });
/** スキルの名前。受け手がその場で読む (写しは持たない)。例: graph-work、dev:write-code-with-intent */
export const skillsSchema: JsonSchema = { type: "array", maxItems: 6, items: { type: "string", pattern: "^[a-z][a-z0-9-]{0,59}(:[a-z][a-z0-9-]{0,59})?$", maxLength: 121 }, description: "担当が読んでから始めるスキルの名前 (dotfiles の <plugin>:<skill>)。中身は書き写さない" };
export const CHECK_ID = "^[a-z][a-z0-9_-]{0,39}$";

export const evidenceSchema: JsonSchema = {
  type: "array", maxItems: 12, description: "合格条件ごとの確認。ok は実際に確かめた結果、evidence は回したコマンドや見た物",
  items: { type: "object", additionalProperties: false, required: ["id", "ok", "evidence"],
    properties: { id: { type: "string", pattern: CHECK_ID, maxLength: 40 }, ok: { type: "boolean" }, evidence: text(500) } },
};
/** tasks_renew と tasks_finish で保存できる欄。 */
export const progressProperties: Record<string, JsonSchema> = {
  checks: evidenceSchema,
  artifacts: { type: "array", maxItems: 12, description: "成果物の場所 (repo と commit。枝があれば branch)",
    items: { type: "object", additionalProperties: false, required: ["repo", "commit"],
      properties: { repo: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,39}/[A-Za-z0-9_.-]{1,100}$", maxLength: 140 }, branch: text(200), commit: { type: "string", pattern: "^[0-9a-f]{7,64}$", maxLength: 64 } } } },
  findings: text(2000, "調べて分かったこと。前の内容を置き換える"),
  decisions: list("決めたこと。足していく"),
  ruledOut: list("試して違うと分かったこと。足していく"),
  notes: list("仲間の専門家 (team) に知らせること・聞くこと。足していく"),
  next: text(500, "次にすること 1 つ。前の内容を置き換える"),
};

const append = (old: string[], add: unknown) => [...new Set([...old, ...((add as string[] | undefined) ?? [])])].slice(-20);

/** 再提出のたびに判定はやり直し、以前の不備は再発を防ぐために残す。 */
export function resetVerification(p: Progress): Progress {
  const issues = Object.entries(p.verified).filter(([, e]) => !e.ok).map(([id, e]) => `${id}: ${e.evidence}`.slice(0, 300));
  return { ...p, verified: {}, ruledOut: append(p.ruledOut, issues) };
}

/** 形は検査済みの入力を重ねる。依頼に無い条件の id は断る。 */
export function merge(p: Progress, args: Record<string, unknown>, checks: Check[], side: "claimed" | "verified", by: string, at: number): Progress {
  const given = (args.checks as { id: string; ok: boolean; evidence: string }[] | undefined) ?? [];
  const unknown = given.filter((c) => !checks.some((k) => k.id === c.id));
  if (unknown.length) throw Error(`unknown check: ${unknown.map((c) => c.id).join(", ")} (known: ${checks.map((c) => c.id).join(", ") || "none"})`);
  const artifacts = (args.artifacts as Artifact[] | undefined) ?? [];
  // 確かめる段階は、確かめている成果物を差し替えない。
  const keep = side === "verified" ? [] : artifacts;
  return {
    ...p,
    [side]: { ...p[side], ...Object.fromEntries(given.map((c) => [c.id, { ok: c.ok, evidence: c.evidence, by, at }])) },
    artifacts: [...p.artifacts.filter((a) => !keep.some((b) => b.repo === a.repo)), ...keep].slice(-12),
    decisions: append(p.decisions, args.decisions),
    ruledOut: append(p.ruledOut, args.ruledOut),
    notes: append(p.notes, args.notes),
    ...(typeof args.findings === "string" ? { findings: args.findings } : {}),
    ...(typeof args.next === "string" ? { next: args.next } : {}),
  };
}

export const passed = (side: Record<string, Evidence>, checks: Check[]) => checks.filter((c) => side[c.id]?.ok).length;
/** まだ良いと確かめていない条件。 */
export const missing = (side: Record<string, Evidence>, checks: Check[]) => checks.filter((c) => !side[c.id]?.ok).map((c) => c.id);
