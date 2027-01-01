// 止まった・戻った・やり直しになった依頼を、受付の改善 (oci/harness-release) のために読み出す。
import type { SqlLike } from "./context.ts";

const DAY = 86_400_000;
/** 初めから順に進んだだけの結果。これしか無い依頼は出さない。 */
const SMOOTH = ["ready", "passed"];
interface Past { stage: string; agent: string | null; outcome: string; summary?: string; seconds: number }

export function troubles(sql: SqlLike, now: number) {
  const rows = sql.exec(`SELECT b.*, coalesce(c.category,'other') AS category FROM task_board b LEFT JOIN harness_categories c ON c.task=b.id
    WHERE b.created>? AND category!='testing' ORDER BY b.created DESC, b.rowid DESC`, now - 14 * DAY).toArray() as Record<string, string & number>[];
  return rows.flatMap((row) => {
    const history = JSON.parse(row.history) as Past[], spec = JSON.parse(row.spec) as { checks?: { id: string; text: string }[] };
    const stopped = (JSON.parse(row.result ?? "{}") as { stopped?: string }).stopped;
    const wrong = Object.entries((JSON.parse(row.progress) as { verified?: Record<string, { ok: boolean; evidence: string }> }).verified ?? {}).filter(([, e]) => !e.ok);
    if (row.state !== "failed" && !row.repairs && history.every((h) => SMOOTH.includes(h.outcome))) return [];
    return [{
      day: new Date(row.created).toISOString().slice(0, 10), category: row.category, capability: row.capability, state: row.state, ...(row.parent ? { branch: true } : {}),
      ...(stopped ? { stopped } : {}), claims: row.claims, repairs: row.repairs, minutes: Math.round(row.used_ms / 60_000),
      ...(spec.checks ? { checks: spec.checks.map((c) => `${c.id}: ${c.text}`) } : {}),
      // 最後に違うと言われた条件と、その理由。
      ...(wrong.length ? { wrong: wrong.map(([id, e]) => `${id}: ${e.evidence.slice(0, 300).toWellFormed()}`) } : {}),
      steps: history.map((h) => ({ stage: h.stage, agent: h.agent, outcome: h.outcome, seconds: h.seconds, ...(SMOOTH.includes(h.outcome) || !h.summary ? {} : { why: h.summary.slice(0, 300).toWellFormed() }) })),
    }];
  }).slice(0, 30);
}
