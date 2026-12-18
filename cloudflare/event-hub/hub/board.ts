import {category} from "./category.ts"
import {Evaluation} from "./evaluation.ts"
import { randomHex } from "./webhook.ts";
import type { SqlLike } from "./core.ts";

// DO 内の同期 SQL のみ。取得から担当確定までネットワークを待たない。
interface Row {
  id:string; source:string; spec:string; owner:string|null; rid:string|null;
  until_ms:number; state:string; result:string|null; tried:string; attempts:number; avoid:string;
}
type Args = Record<string,unknown>;
const TTL = 5*60_000;
function str(x:unknown,n:number) {
  if(typeof x!=="string" || !x.trim() || x.length>n) throw Error("invalid task field");
  return x;
}
export class Board {
  readonly evaluation:Evaluation
  private sql:SqlLike;
  private now:()=>number;
  private notice:(capability:string)=>void
  constructor(sql:SqlLike,now:()=>number,notice:(capability:string)=>void=()=>{}) {
    this.notice=notice
    this.evaluation=new Evaluation(sql)
    this.sql=sql; this.now=now;
    this.q(`CREATE TABLE IF NOT EXISTS task_board (
      id TEXT PRIMARY KEY, source TEXT, idem TEXT, spec TEXT, capability TEXT, avoid TEXT,
      state TEXT DEFAULT 'waiting', owner TEXT, rid TEXT, until_ms INTEGER DEFAULT 0,
      attempts INTEGER DEFAULT 0, tried TEXT DEFAULT '[]', result TEXT, created INTEGER,
      UNIQUE(source,idem))`);
    this.q("CREATE INDEX IF NOT EXISTS board_state ON task_board(state,until_ms)");
  }
  private q(s:string,...args:unknown[]) {return this.sql.exec(s,...args).toArray() as unknown as Row[]}
  due() {
    return (this.sql.exec("SELECT MIN(until_ms) AS due FROM task_board WHERE state IN ('working','waiting') AND until_ms>0").toArray()[0]?.due as number|null)??null
  }
  expire() {
    const now=this.now()
    this.q("UPDATE task_board SET tried='[]',until_ms=0 WHERE state='waiting' AND tried!='[]' AND until_ms<=?",now)
    this.sql.exec(`UPDATE harness_runs SET ended=(SELECT until_ms FROM task_board WHERE id=harness_runs.task),
      outcome='expired' WHERE ended IS NULL AND rid IN
      (SELECT rid FROM task_board WHERE state='working' AND until_ms<=?)`,now)
    const expired=this.q(`UPDATE task_board SET state=CASE WHEN attempts>=3 THEN 'failed' ELSE 'waiting' END,
      owner=NULL,rid=NULL,until_ms=0 WHERE state='working' AND until_ms<=? RETURNING *`,now)
    for(const r of expired) if(r.state==='waiting') this.notice(JSON.parse(r.spec).capability)
  }
  prune(before:number) {this.evaluation.prune(this.now());this.q("DELETE FROM task_board WHERE created<? AND state!='working'",before)}
  private view(row:Row) {
    return {taskId:row.id,state:row.state,agent:row.owner,attempts:row.attempts,
      requestId:row.state==="done"||row.state==="failed"?row.rid:null,
      data:row.result?JSON.parse(row.result):null}
  }
  submit(p:string,a:Args) {
    const key=str(a.key,160), title=str(a.title,80), body=str(a.body,4000);
    const capability=str(a.capability??"general",80);
    const after=a.reviewOf===undefined?null:str(a.reviewOf,80)
    const kind=category(title,a.category,!!after)
    const spec=JSON.stringify({title,body,capability,reviewOf:after,category:a.category})
    const prior=this.q("SELECT * FROM task_board WHERE source=? AND idem=?",p,key)[0]
    if(prior) {
      if(prior.spec!==spec) throw Error("key reused with different task")
      return this.view(prior)
    }
    let avoid=""
    if(after) {
      const prev=this.q("SELECT * FROM task_board WHERE source=? AND id=? AND state='done'",p,after)[0]
      if(!prev?.owner) throw Error("review requires a completed task")
      avoid=prev.owner
    }
    const id="task_"+randomHex(16)
    const task=this.view(this.q("INSERT INTO task_board(id,source,idem,spec,capability,avoid,created) VALUES (?,?,?,?,?,?,?) RETURNING *",id,p,key,spec,capability,avoid,this.now())[0])
    this.evaluation.classify(id,kind)
    this.notice(capability)
    return task
  }
  status(p:string,id:unknown,cancel=false) {
    this.expire()
    const key=str(id,80)
    if(cancel) this.sql.exec(`DELETE FROM harness_runs WHERE ended IS NULL AND rid IN
      (SELECT rid FROM task_board WHERE source=? AND id=? AND state='working')`,p,key)
    if(cancel) this.q("UPDATE task_board SET state='cancelled',rid=NULL WHERE source=? AND id=? AND state IN ('waiting','working')",p,key)
    const row=this.q("SELECT * FROM task_board WHERE source=? AND id=?",p,key)[0]
    if(!row) throw Error("unknown task")
    return this.view(row)
  }
  private next(p:string,caps:string[]|null) {
    this.expire()
    return this.q(`SELECT * FROM task_board WHERE state='waiting' AND avoid<>?
      AND (? IS NULL OR capability IN (SELECT value FROM json_each(?)))
      AND ? NOT IN (SELECT value FROM json_each(tried)) ORDER BY rowid LIMIT 1`,p,caps?1:null,JSON.stringify(caps),p)[0]
  }
  available(p:string,caps:string[]|null) {return !!this.next(p,caps)}
  claim(p:string,caps:string[],model?:unknown) {
    if(!Array.isArray(caps)||caps.length>32||caps.some(c=>typeof c!=="string"||c.length>80)) throw Error("invalid capabilities")
    const row=this.next(p,caps)
    if(!row) return null
    const rid="req_"+randomHex(24)
    const picked=this.q(`UPDATE task_board SET state='working',result=NULL,owner=?,rid=?,until_ms=?,attempts=attempts+1
      WHERE id=? AND state='waiting' RETURNING *`,p,rid,this.now()+TTL,row.id)[0]
    if(picked) this.evaluation.start(rid,row.id,p,model,JSON.parse(row.spec).capability,!!row.avoid,this.now())
    return picked?this.grant(picked):null
  }
  private grant(row:Row) {
    const {title,body}=JSON.parse(row.spec)
    return {taskId:row.id,requestId:row.rid!,title,body,leaseUntil:row.until_ms}
  }
  active(p:string) {
    this.expire()
    return this.q("SELECT * FROM task_board WHERE state='working' AND owner=?",p).map(row=>this.grant(row))
  }
  renew(p:string,rid:unknown) {
    const row=this.q("UPDATE task_board SET until_ms=? WHERE owner=? AND rid=? AND state='working' AND until_ms>? RETURNING *",this.now()+TTL,p,str(rid,80),this.now())[0]
    return {renewed:!!row,leaseUntil:row?.until_ms}
  }
  finish(p:string,a:Args) {
    const rid=str(a.requestId,80)
    const row=this.q("SELECT * FROM task_board WHERE owner=? AND rid=? AND state='working' AND until_ms>?",p,rid,this.now())[0]
    if(!row) return {accepted:false}
    if(!['done','failed'].includes(String(a.result)) || typeof a.result!=="string") throw Error("invalid outcome")
    str(a.summary,4000)
    const result=JSON.stringify(a)
    if(result.length>12000) throw Error("result too large")
    this.evaluation.end(rid,a.result,this.now())
    if(a.result==="failed" && row.attempts<3) {
      this.q("UPDATE task_board SET state='waiting',result=?,owner=NULL,rid=NULL,tried=json_insert(tried,'$[#]',?),until_ms=? WHERE id=?",result,p,this.now()+30*60_000,row.id)
      this.notice(JSON.parse(row.spec).capability)
    } else this.q("UPDATE task_board SET state=?,result=? WHERE id=?",a.result,result,row.id)
    return {accepted:true}
  }
}
