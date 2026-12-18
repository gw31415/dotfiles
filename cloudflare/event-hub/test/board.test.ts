import {test} from "node:test"
import assert from "node:assert/strict"
import {Board} from "../hub/board.ts"
import {clock,memorySql} from "./helpers.ts"
const input={key:"k",title:"title",body:"body"}
test("再送・同時取得・再起動・期限切れ・別担当のレビュー",()=>{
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
 assert.equal(b.renew("third",a.requestId).renewed,true)
 c.add(240000)
 assert.equal(b.claim("next",["general"]),null)
 c.add(61000)
 const next=b.claim("next",["general"])!
 const res={requestId:next.requestId,result:"done",summary:"ok"}
 assert(!b.finish("third",{...res,requestId:a.requestId}).accepted)
 assert(!b.finish("third",res).accepted)
 assert(b.finish("next",res).accepted)
 assert(!b.finish("next",res).accepted)
 const rev=b.submit("user",{...input,key:"review",reviewOf:t.taskId})
 assert.equal(b.claim("next",["general"]),null)
 const review=b.claim("fourth",["general"])!
 assert.equal(review.taskId,rev.taskId)
 b.status("user",rev.taskId,true)
 assert(!b.finish("fourth",{...res,requestId:review.requestId}).accepted)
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
