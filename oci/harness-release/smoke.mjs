// 受付が本番で働いているかを、試しの依頼を実際に通して確かめる。入れ替えの前と後に同じものを回す。
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'

const checks=[{id:'a',text:'a'},{id:'b',text:'b'}], yes=(...ids)=>ids.map(id=>({id,ok:true,evidence:'試し'}))
const base={title:'入れ替えの試し',body:'受付が働いているかの試し。何も変えない。',category:'testing'}

/** 取得して途中まで進めた依頼を 1 件残す。入れ替えの後で続きから終わらせる。 */
export async function begin(call) {
  const cap='smoke-'+randomUUID().slice(0,8)
  const {taskId}=await call('tasks_submit',{...base,key:cap,capability:cap,checks})
  const {task}=await call('tasks_claim',{capabilities:[cap]})
  assert.equal(task.kind,'work')
  assert.equal((await call('tasks_renew',{requestId:task.requestId,checks:yes('a')})).renewed,true)
  return {taskId,cap,requestId:task.requestId}
}
/** 途中から終わりまで。証拠の無い完了が断られ、違った条件が戻り、二度目の完了が断られることも見る。 */
export async function end(call,{taskId,cap,requestId}) {
  const short=await call('tasks_finish',{requestId,result:'done',summary:'試し'})
  assert.deepEqual([short.accepted,short.missing],[false,['b']])
  assert.equal((await call('tasks_finish',{requestId,result:'done',summary:'試し',checks:yes('b')})).state,'review')
  assert.equal((await call('tasks_verdict',{taskId,checks:[...yes('a'),{id:'b',ok:false,evidence:'試しに戻す'}]})).state,'waiting')
  const {task}=await call('tasks_claim',{capabilities:[cap]})
  assert.ok(task.requestId!==requestId)
  assert.equal((await call('tasks_finish',{requestId,result:'done',summary:'前の取得'})).accepted,false)
  assert.equal((await call('tasks_finish',{requestId:task.requestId,result:'done',summary:'試し',checks:yes('a','b')})).state,'review')
  const done=await call('tasks_verdict',{taskId,checks:yes('a','b')})
  assert.deepEqual([done.state,done.used.repairs],['done',1])
  await assert.rejects(call('tasks_submit',{...base,key:cap+'-bad',checks,flow:{start:'w',stages:[{id:'w',kind:'work',next:[{on:'ready',to:'done'}]}]}}),/invalid flow/)
}
/** OCI の受け手まで届いて返ること (受け手はどれも同じコードなので 1 つで見る)。ほかの作業中で順番が来ないだけなら、after の後につながっていればよい。 */
export async function workers(call,{after=0,names=['glm'],limit=4*60_000,wait=25}={}) {
  const since=Date.now(), key='smoke-'+randomUUID().slice(0,8)
  await Promise.all(names.map(async name=>{
    let t=await call('tasks_submit',{...base,key:key+name,capability:name,body:'「OK」とだけ返す。ファイルも道具も使わない。'})
    while(['waiting','working'].includes(t.state) && !t.history?.some(h=>h.outcome==='limited') && Date.now()-since<limit) t=await call('tasks_status',{taskId:t.taskId,waitSeconds:wait})
    if(t.state==='done') return
    if(t.history?.some(h=>h.outcome==='limited')) return void await call('tasks_cancel',{taskId:t.taskId}).catch(()=>{}) // 枠が尽きていても、届いて返っている
    await call('tasks_cancel',{taskId:t.taskId}).catch(()=>{})
    const s=(await call('events_status',{})).sockets?.find(s=>s.principal===name)
    assert.ok(t.state==='waiting' && s?.openJobs>0 && !s.downSince && Date.parse(s.lastUp)>=after,name+': '+t.state)
  }))
}
/** 入れ替えの後は、途中の依頼 half と、入れ替えた時刻 after を渡す。 */
export async function smoke(call,{half,after}={}) {
  await end(call,half??await begin(call))
  await workers(call,{after})
}
