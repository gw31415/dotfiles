// 担当の返事を、段階の結果にする。言い分ではなく、条件ごとの証拠で決める。
import { covers, type Stage } from "./flow.ts";
import { missing, type Check, type Progress } from "./progress.ts";

type Args = Record<string, unknown>;
export type Judged = { outcome: string } | { missing: string[]; need: "findings" | "question" | "checks" | "experts" };

/** result: done のときの結果。足りなければ何が要るかを返す。 */
export function judge(stage: Stage, a: Args, progress: Progress, all: Check[]): Judged {
  if (stage.kind === "verify" || stage.kind === "review") {
    const checks = covers(stage, all), wrong = checks.filter((c) => progress.verified[c.id]?.ok === false).map((c) => c.id);
    if (wrong.length) return { outcome: wrong.length === 1 && stage.next[`wrong:${wrong[0]}`] ? `wrong:${wrong[0]}` : "wrong" };
    const left = missing(progress.verified, checks);
    return left.length ? { missing: left, need: "checks" } : { outcome: "passed" };
  }
  const outcome = typeof a.outcome === "string" ? a.outcome : "ready";
  if (outcome !== "ready" && (outcome === "stuck" || !Object.hasOwn(stage.next, outcome))) throw Error(`unhandled transition: ${stage.id}/${outcome}`);
  if (stage.next[outcome] === "asking" && typeof a.question !== "string") return { missing: ["question"], need: "question" };
  if (stage.kind === "work") {
    // 自分で決めた結果 (作らずに調べ直すなど) は、作り終えたことにならないので証拠を求めない。
    const left = outcome === "ready" ? missing(progress.claimed, covers(stage, all)) : [];
    return left.length ? { missing: left, need: "checks" } : { outcome };
  }
  if (stage.kind === "recruit" && outcome === "ready" && !Array.isArray(a.experts)) return { missing: ["experts"], need: "experts" };
  return progress.findings ? { outcome } : { missing: ["findings"], need: "findings" };
}
