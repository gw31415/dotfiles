import {test} from "node:test"
import assert from "node:assert/strict"
import {Board} from "../hub/board.ts"
import {clock,memorySql} from "./helpers.ts"
const input={key:"k",title:"title",body:"body"}
test("再送・同時取得・再起動・期限切れ",()=>{
 const c=clock(),sql=memorySql(),b=new Board(sql,c.now)
 const t=b.submit("user",input)
 assert.deepEqual(b.submit("user",input),t)
 assert.throws(()=>b.submit("user",{...input,title:"changed"}))
 assert.throws(()=>b.status("other",t.taskId))
 assert.equal(b.claim("third",["other"]),null)
 const a=b.claim("third",["general"])!
 const restarted=new Board(sql,c.now)
 assert.equal(restarted.claim("next",["general"]),null)
 c.add(240000)
 assert.equal(b.renew("third",{requestId:a.requestId}).renewed,true)
 c.add(240000)
 assert.equal(b.claim("next",["general"]),null)
 c.add(61000)
 const next=b.claim("next",["general"])!
 const res={requestId:next.requestId,result:"done",summary:"ok"}
 assert(!b.finish("third",{...res,requestId:a.requestId}).accepted)
 assert(!b.finish("third",res).accepted)
 assert(b.finish("next",res).accepted)
 assert(!b.finish("next",res).accepted)
})
test("失敗を別の担当が取得し上限で終了",()=>{
 const b=new Board(memorySql(),Date.now)
 const t=b.submit("user",input)
 for(const worker of ["a","b","c"]){
   const r=b.claim(worker,["general"])!
   b.finish(worker,{requestId:r.requestId,result:"failed",summary:"error"})
   assert.equal(b.claim(worker,["general"]),null)
 }
 assert.equal(b.status("user",t.taskId).state,"failed")
})

test("評価は失敗と再試行を分離し、権限・再送・前週・保管期限を守る",()=>{
 const c=clock(),sql=memorySql(),b=new Board(sql,c.now)
 const {taskId}=b.submit("caller",{...input,checks:[{id:"ok",text:"t"}]})
 const first=b.claim("one",["general"],"v1")!
 b.finish("one",{requestId:first.requestId,result:"failed",summary:"error"})
 const next=b.claim("two",["general"],"v2")!
 c.add(3500)
 const result={requestId:next.requestId,result:"done",summary:"ok",checks:[{id:"ok",ok:true,evidence:"e"}]}
 assert(b.finish("two",result).accepted)
 assert(!b.finish("two",result).accepted)
 const e=new Board(sql,c.now).evaluation
 const verdict={taskId,checks:[{id:"ok",ok:false,evidence:"違う"}]}
 assert.throws(()=>b.verdict("two",verdict),/unknown task/)
 assert(b.verdict("caller",verdict).accepted)
 assert.throws(()=>b.verdict("caller",verdict),/unhandled transition/)
 const rows=e.report(c.now(),null).rows
 assert.equal(rows.length,2)
 assert.equal(rows[0]!.failed,1)
 assert.equal(rows[0]!.passPct,null)
 assert.equal(rows[1]!.passPct,0)
 assert.equal(rows[1]!.meanDoneSeconds,3.5)
 assert.equal(rows[1]!.graded,1)
 assert.equal(rows[1]!.model,"v2")
 assert.equal(e.report(c.now(),"one").rows.length,1)
 c.add(7*86400000)
 assert.equal(e.report(c.now(),"two").rows[0]!.period,"prior7d")
 c.add(7*86400000)
 e.prune(c.now())
 assert.equal(e.report(c.now(),null).rows.length,0)
})

test("失効は1回だけ、取消と実行中は集計対象外",()=>{
 const c=clock(),sql=memorySql(),b=new Board(sql,c.now)
 const {taskId}=b.submit("caller",input)
 b.claim("one",["general"])
 assert.equal(b.activeCount("one"),1)
 c.add(300001)
 assert.equal(b.activeCount("one"),0)
 assert.equal(sql.exec("SELECT state FROM task_board").toArray()[0]!.state,"working")
 b.expire(); b.expire()
 b.claim("reviewer",["general"])
 assert.equal(b.evaluation.report(c.now(),"reviewer").rows.length,0)
 b.cancel("caller",taskId)
 assert.equal(b.evaluation.report(c.now(),"reviewer").rows.length,0)
 assert.equal(b.evaluation.report(c.now(),"one").rows[0]!.expired,1)
})

test("種類は評価にだけ使い、同じ能力の取得順や再送を変えない",()=>{
 const c=clock(),b=new Board(memorySql(),c.now)
 const a=b.submit("caller",{...input,title:"不具合の修正"})
 const t={...input,key:"second",category:"research"}
 const z=b.submit("caller",t)
 assert.deepEqual(z,b.submit("caller",t))
 assert.throws(()=>b.submit("caller",{...input,key:"bad",category:"bad"}))
 for(const task of [a,z]){
  const pick=b.claim("one",["general"])!
  assert.equal(pick.taskId,task.taskId)
  b.finish("one",{requestId:pick.requestId,result:"done",summary:"ok"})
 }
 assert.deepEqual(b.evaluation.report(c.now(),null).rows.map(x=>x.category),["debugging","research"])
})
test("claim/finish trace never infers a trigger from the task notice",()=>{
 const c=clock(),sql=memorySql(),b=new Board(sql,c.now,()=>"123")
 const run="12345678-1234-1234-1234-123456789abc"
 b.submit("u",input)
 const empty=b.claimWithTrace("dots",["other"],undefined,"121",run)
 assert.equal(empty.task,null)
 const a=b.claimWithTrace("dots",["general"],undefined,undefined,undefined)
 const finish={requestId:a.task!.requestId,result:"done",summary:"not logged"}
 assert(!b.finish("other",finish).accepted)
 assert.deepEqual(b.trace("other"),[])
 assert(b.finish("dots",finish).accepted)
 assert(!b.finish("dots",finish).accepted)
 const rows=new Board(sql,c.now).trace("dots")
 assert.deepEqual(rows.map(r=>r.outcome),["rejected","done","claimed","empty"])
 assert.equal(rows[0]!.claimId,a.claimId)
 assert.equal(rows[1]!.requestId,finish.requestId)
 assert.equal(rows[1]!.taskCursor,"123")
 assert.equal(rows[1]!.triggerCursor,null)
 assert.equal(rows[1]!.runId,null)
 assert.equal(rows[3]!.runId,run)
 assert.equal(rows[3]!.triggerCursor,"121")
 assert(!JSON.stringify(rows).includes("not logged"))
 b.prune(c.now()+1)
 assert.deepEqual(b.trace("dots"),[])
})
test("socket claim and MCP finish share a trace; no invented run id",()=>{
 const b=new Board(memorySql(),clock().now)
 b.submit("u",input)
 const task=b.claim("reader",["general"])!
 assert(b.finish("reader",{requestId:task.requestId,summary:"ok",result:"done"}).accepted)
 assert.deepEqual(b.trace("reader").map(x=>[x.outcome,x.requestId,x.runId]),[["done",task.requestId,null],["claimed",task.requestId,null]])
})

test("自分の成果を自分で確かめても採点しない。確かめ方の指定の誤りは登録で断る",()=>{
 const c=clock(), b=new Board(memorySql(),c.now), checks=[{id:"ok",text:"t"}]
 const {taskId}=b.submit("me",{...input,checks})
 const t=b.claim("me",["general"])!
 const done=[{id:"ok",ok:true,evidence:"e"}]
 b.finish("me",{requestId:t.requestId,result:"done",summary:"ok",checks:done})
 assert.equal(b.verdict("me",{taskId,checks:done}).state,"done")
 const [row]=b.evaluation.report(c.t,"me").rows // 偽の時計で読む。実時刻だと行が期間の外に出て、何も確かめない
 assert.deepEqual([row?.done,row?.graded],[1,0])
 for(const bad of [{verify:"other"},{checks:[...checks,...checks]},{checks:[],verify:"other"},{checks,verifyCapability:"x"}])
  assert.throws(()=>b.submit("me",{...input,key:"bad",...bad}))
})
test("休んでいる担当が取り直せる時刻に起きる",()=>{
 const c=clock(),b=new Board(memorySql(),c.now)
 b.submit("u",input)
 assert.equal(b.due(),null)
 const t=b.claim("a",["general"])!
 assert.equal(b.due(),c.t+300000)
 b.finish("a",{requestId:t.requestId,result:"failed",summary:"x"})
 assert.equal(b.due(),c.t+30*60000)
 assert(!b.available("a",null)); assert(b.available("b",null))
 c.add(30*60000)
 assert(b.available("a",null)); assert.equal(b.due(),null)
})
test("前の形の表で作業中・待ちの依頼を失わずに引き継ぐ",()=>{
 const c=clock(),sql=memorySql()
 sql.exec(`CREATE TABLE task_board (
   id TEXT PRIMARY KEY, source TEXT, idem TEXT, spec TEXT, capability TEXT, avoid TEXT,
   state TEXT DEFAULT 'waiting', owner TEXT, rid TEXT, until_ms INTEGER DEFAULT 0,
   attempts INTEGER DEFAULT 0, tried TEXT DEFAULT '[]', result TEXT, created INTEGER, UNIQUE(source,idem))`)
 const spec=JSON.stringify({title:"t",body:"b",capability:"gpt",reviewOf:null})
 sql.exec("INSERT INTO task_board VALUES('task_w','u','1',?,'gpt','','working','gpt','req_1',?,1,'[]',NULL,?)",spec,c.t+60000,c.t)
 sql.exec("INSERT INTO task_board VALUES('task_q','u','2',?,'gpt','','waiting',NULL,NULL,?,1,'[\"gpt\"]','{\"result\":\"failed\"}',?)",spec,c.t+60000,c.t)
 const b=new Board(sql,c.now)
 assert.equal(b.active("gpt")[0]!.requestId,"req_1")
 assert(b.finish("gpt",{requestId:"req_1",result:"done",summary:"ok"}).accepted)
 assert.equal(b.status("u","task_w").data!.summary,"ok")
 assert.equal(b.claim("gpt",["gpt"])!.taskId,"task_q")
})
test("流れの入る前の形で、確認待ち・確認中の依頼を引き継ぐ",()=>{
 const c=clock(),sql=memorySql(),checks=[{id:"ok",text:"t"}],yes=[{id:"ok",ok:true,evidence:"e"}]
 let b=new Board(sql,c.now)
 const r=b.submit("u",{...input,checks}), v=b.submit("u",{...input,key:"v",checks,verify:"other"})
 for(const _ of [r,v]){const t=b.claim("a",["general"])!;b.finish("a",{requestId:t.requestId,result:"done",summary:"s",checks:yes})}
 // 前の版は、出し手の確認を work のまま、避ける担当を名前 1 つで持っていた。
 sql.exec("UPDATE task_board SET stage='work',makers='{}' WHERE id=?",r.taskId)
 sql.exec("UPDATE task_board SET avoid='a',makers='{}' WHERE id=?",v.taskId)
 b=new Board(sql,c.now)
 assert.equal(b.verdict("u",{taskId:r.taskId,checks:yes}).state,"done")
 assert.equal(b.claim("a",["general"]),null)
 const t=b.claim("b",["general"])!
 assert(b.finish("b",{requestId:t.requestId,result:"done",summary:"s",checks:yes}).accepted)
 assert.equal(b.status("u",v.taskId).state,"done")
})
test("1 つの担当しか取れない確認は、登録で直し方を返して断る",()=>{
 const b=new Board(memorySql(),clock().now,undefined,undefined,new Set(["gpt","glm"])),checks=[{id:"ok",text:"t"}]
 assert.throws(()=>b.submit("u",{...input,capability:"gpt",checks,verify:"other"}),/verify: gpt が自分の成果を確かめる形になる。capability に別の担当/)
 assert.equal(b.submit("u",{...input,capability:"gpt",checks,verify:"other",verifyCapability:"glm"}).state,"waiting")
 assert.throws(()=>b.submit("u",{...input,key:"x",checks,verify:"other",flow:{start:"a",stages:[]}}),/flow を書くときは verify を省く/)
})
