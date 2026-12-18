import {hub} from '../event-tasks/queue.mjs'
import {ready,model,decide} from './jev.mjs'
import {setTimeout as sleep} from 'node:timers/promises'
export async function work(call=hub,judge=decide){
 const {task}=await call('tasks_claim',{model:'typesafe/'+model,capabilities:['typed-decision']})
 if(!task)return false
 const requestId=task.requestId
 let summary,result='failed'
 try{
  const spec=JSON.parse(task.body)
  if(spec.allowTypeSafe!==true)throw Error()
  const answers=await judge(spec)
  summary=JSON.stringify(Object.fromEntries(Object.entries(spec.questions).map(([k,q])=>[k,answers[k][q.type]])))
  if(summary.length>4000)throw Error()
  result='done'
 }catch{summary='Decision unavailable or invalid input'}
 if(!(await call('tasks_finish',{requestId,summary,result})).accepted)throw Error('Lease lost')
 return result==='done'
}
if(import.meta.main)for(;;){
 try{if(await ready()&&await work())continue}catch{console.error('Event Hub decision unavailable')}
 await sleep(60000)
}
