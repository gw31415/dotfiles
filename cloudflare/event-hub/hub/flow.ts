// 依頼の段階と、結果ごとの次の行き先。表に無い組み合わせは通さない (思わぬ結果を承認とみなさない)。
// 段階の中の繰り返し (何回まで、何分まで) は board.ts が守る。

/** 担当が取って進める段階。 */
export const STAGES = ["investigate", "work", "verify"] as const;
export type Stage = (typeof STAGES)[number];
/** 出し手の番か、終わり。 */
export type Stop = "review" | "asking" | "done" | "failed";

/** 同じ段階の次の担当に渡す終わり方。前進が無い試行だけを回数に数える。 */
export const RETRY = ["handoff", "failed", "timeout", "interrupted", "limited", "expired"] as const;
export type Outcome = (typeof RETRY)[number]
  | "ready" | "candidate" | "submitted" | "accepted" | "passed" | "wrong_output" | "missing_input" | "answered" | "exhausted";

const retry = (stage: Stage) => Object.fromEntries(RETRY.map((o) => [o, stage])) as Record<(typeof RETRY)[number], Stage>;

export const ROUTES: Record<Stage | "review" | "asking", Partial<Record<Outcome, Stage | Stop | "back">>> = {
  // 調べるだけの段階。変更は残さない。
  investigate: { ...retry("investigate"), ready: "work", missing_input: "asking", exhausted: "failed" },
  // candidate: 別の担当が確かめる。submitted: 出し手が確かめる。accepted: 確かめる段階なし。
  work: { ...retry("work"), candidate: "verify", submitted: "review", accepted: "done", missing_input: "asking", exhausted: "failed" },
  // 合わなければ作業に戻す。調査からはやり直さない。
  verify: { ...retry("verify"), passed: "done", wrong_output: "work", missing_input: "asking", exhausted: "failed" },
  review: { passed: "done", wrong_output: "work", exhausted: "failed" },
  // 答えが来たら、聞いた段階に戻る。
  asking: { answered: "back", exhausted: "failed" },
};

export function next(stage: string, outcome: string): Stage | Stop | "back" {
  const row = Object.hasOwn(ROUTES, stage) ? ROUTES[stage as Stage] : undefined;
  const to = row && Object.hasOwn(row, outcome) ? row[outcome as Outcome] : undefined;
  if (!to) throw Error(`unhandled transition: ${stage}/${outcome}`);
  return to;
}
