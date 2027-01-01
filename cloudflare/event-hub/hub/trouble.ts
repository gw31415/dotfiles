// 止まった・戻った・やり直しになった依頼を、受付の改善 (oci/harness-release) のために読み出す。
import type { SqlLike } from "./context.ts";

const DAY = 86_400_000;
/** 初めから順に進んだだけの結果。これしか無い依頼は出さない。 */
const SMOOTH = ["ready", "passed"];
/** 受付の決まりのせいではない中断。最後まで終わっていれば、新しい失敗とは数えない。 */
const OUTSIDE = [...SMOOTH, "interrupted", "limited", "missing_input"];
const ENDED = ["done", "failed", "cancelled"];
interface Past { stage: string; agent: string | null; outcome: string; summary?: string; seconds: number }
type Row = Record<string, string & number>;

export class Troubles {
  private readonly sql: SqlLike;
  private readonly now: () => number;

  constructor(sql: SqlLike, now: () => number) {
    this.sql = sql;
    this.now = now;
    const made = sql.exec("PRAGMA table_info(harness_seen)").toArray().length > 0;
    sql.exec("CREATE TABLE IF NOT EXISTS harness_seen(task TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    if (!made) this.see(this.fresh()); // 置いた時より前の失敗は、新しい失敗と数えない
  }

  /** 直近 14 日の、うまくいかなかった依頼。試し (testing) は除く。 */
  private rows() {
    const rows = this.sql.exec(`SELECT b.*, coalesce(c.category,'other') AS category, s.at AS seen FROM task_board b
      LEFT JOIN harness_categories c ON c.task=b.id LEFT JOIN harness_seen s ON s.task=b.id
      WHERE b.created>? AND category!='testing' ORDER BY b.created DESC, b.rowid DESC`, this.now() - 14 * DAY).toArray() as Row[];
    return rows.map((row) => ({ row, history: JSON.parse(row.history!) as Past[] }))
      .filter(({ row, history }) => row.state === "failed" || row.repairs || history.some((h) => !SMOOTH.includes(h.outcome)));
  }

  /**
   * まだ見ていない、終わった失敗の id。1 つの依頼は 1 度しか数えないので、同じ失敗を出し直さない。
   * 受付の外の中断だけで済んだものと、own で始まる key の依頼 (改善そのもの) は数えない。
   */
  fresh(own?: string): string[] {
    return this.rows().filter(({ row, history }) => row.seen === null && ENDED.includes(row.state!) && !(own && String(row.idem).startsWith(own)) &&
      (row.state === "failed" || row.repairs || history.some((h) => !OUTSIDE.includes(h.outcome)))).map(({ row }) => row.id!);
  }
  see(ids: string[]) {
    for (const id of ids) this.sql.exec("INSERT OR IGNORE INTO harness_seen VALUES(?,?)", id, this.now());
    this.sql.exec("DELETE FROM harness_seen WHERE task NOT IN (SELECT id FROM task_board)");
  }

  list(ids?: string[]) {
    return this.rows().filter(({ row }) => !ids || ids.includes(String(row.id))).slice(0, 30).map(({ row, history }) => {
      const spec = JSON.parse(row.spec!) as { checks?: { id: string; text: string }[] }, { stopped } = JSON.parse(row.result ?? "{}") as { stopped?: string };
      const wrong = Object.entries((JSON.parse(row.progress!) as { verified?: Record<string, { ok: boolean; evidence: string }> }).verified ?? {}).filter(([, e]) => !e.ok);
      return {
        id: String(row.id), day: new Date(row.created!).toISOString().slice(0, 10), category: row.category, capability: row.capability, state: row.state, ...(row.parent ? { branch: true } : {}),
        // 改善に初めて渡した時刻。いちばん新しいものが、今回の新しい失敗。
        ...(row.seen ? { seen: new Date(row.seen).toISOString() } : {}),
        ...(stopped ? { stopped } : {}), claims: row.claims, repairs: row.repairs, minutes: Math.round(row.used_ms! / 60_000),
        ...(spec.checks ? { checks: spec.checks.map((c) => `${c.id}: ${c.text}`) } : {}),
        // 最後に違うと言われた条件と、その理由。
        ...(wrong.length ? { wrong: wrong.map(([id, e]) => `${id}: ${e.evidence.slice(0, 300).toWellFormed()}`) } : {}),
        steps: history.map((h) => ({ stage: h.stage, agent: h.agent, outcome: h.outcome, seconds: h.seconds, ...(SMOOTH.includes(h.outcome) || !h.summary ? {} : { why: h.summary.slice(0, 300).toWellFormed() }) })),
      };
    });
  }
}
