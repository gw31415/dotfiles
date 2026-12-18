import type { SqlLike } from "./core.ts"

const WEEK=7*86400000

// 本文・結果文を複製せず、取得時の構成と試行を保存する。
export class Evaluation {
  private sql:SqlLike
  constructor(sql:SqlLike) {
    this.sql=sql
    sql.exec("CREATE TABLE IF NOT EXISTS harness_categories(task TEXT PRIMARY KEY,category TEXT NOT NULL)")
    sql.exec(`CREATE TABLE IF NOT EXISTS harness_runs(
      rid TEXT PRIMARY KEY, task TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL,
      capability TEXT NOT NULL, role TEXT NOT NULL, started INTEGER NOT NULL,
      ended INTEGER, outcome TEXT, passed INTEGER)`)
    sql.exec("CREATE INDEX IF NOT EXISTS harness_ended ON harness_runs(ended)")
  }
  classify(task:string,category:string) {
    this.sql.exec("INSERT INTO harness_categories VALUES (?,?)",task,category)
  }
  start(rid:string,task:string,agent:string,model:unknown,cap:string,review:boolean,now:number) {
    const label=typeof model==="string" && /^[a-zA-Z0-9_.:/@+-]{1,100}$/.test(model)?model:"unknown"
    this.sql.exec("INSERT INTO harness_runs(rid,task,agent,model,capability,role,started) VALUES (?,?,?,?,?,?,?)",
      rid,task,agent,label,cap,review?"review":"work",now)
  }
  end(rid:string,outcome:string,now:number) {
    this.sql.exec("UPDATE harness_runs SET ended=?,outcome=? WHERE rid=? AND ended IS NULL",now,outcome,rid)
  }
  // 確定済み判定の再送は許可。同じ試行への矛盾する判定は受け付けない。
  grade(source:string,taskId:unknown,passed:unknown) {
    if(typeof taskId!=="string" || typeof passed!=="boolean") throw Error("invalid grade")
    const ok=this.sql.exec(`UPDATE harness_runs SET passed=? WHERE task=? AND outcome='done'
      AND (passed IS NULL OR passed=?) AND rid IN
      (SELECT rid FROM task_board WHERE id=? AND source=? AND state='done' AND owner<>source)
      RETURNING passed`,+passed,taskId,+passed,taskId,source).toArray()
    return {accepted:ok.length===1}
  }
  prune(now:number) {
    this.sql.exec("DELETE FROM harness_runs WHERE ended<=?",now-2*WEEK)
    this.sql.exec("DELETE FROM harness_categories WHERE task NOT IN (SELECT id FROM task_board) AND task NOT IN (SELECT task FROM harness_runs)")
  }
  report(now:number,agent:string|null) {
    const rows=this.sql.exec(`SELECT agent,model,capability,role,coalesce(c.category,'other') AS category,
      CASE WHEN ended>? THEN 'last7d' ELSE 'prior7d' END AS period,
      count(*) AS attempts, sum(outcome='done') AS done, sum(outcome='failed') AS failed,
      sum(outcome='expired') AS expired, round(100.0*avg(outcome='done'),1) AS completionPct,
      round(avg(CASE WHEN outcome='done' THEN ended-started END)/1000.0,1) AS meanDoneSeconds,
      count(passed) AS graded, coalesce(sum(passed),0) AS passed, round(100.0*avg(passed),1) AS passPct
      FROM harness_runs LEFT JOIN harness_categories c USING(task) WHERE ended>? AND outcome IN ('done','failed','expired')
      AND (? IS NULL OR agent=?) GROUP BY agent,model,capability,role,coalesce(c.category,'other'),period
      ORDER BY agent,model,capability,role,coalesce(c.category,'other'),period`,now-WEEK,now-2*WEEK,agent,agent).toArray()
    return {asOf:new Date(now).toISOString(),rows}
  }
}
