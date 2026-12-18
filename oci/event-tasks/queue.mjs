// 依頼は信頼したローカルの出し手だけが作る。返答の文章を次の命令として評価しない。
import {portal} from '../glm-hub/portal.ts'
import {createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync,renameSync,existsSync} from 'node:fs'
import {homedir} from 'node:os'
import assert from 'node:assert/strict'

export const dir = homedir()+'/.local/state/event-tasks'
export const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex')
export const read = file => JSON.parse(readFileSync(file,'utf8'))
export function save(file,value) {
  mkdirSync(dir,{recursive:true,mode:0o700})
  writeFileSync(file+'.tmp',JSON.stringify(value,null,2),{mode:0o600})
  renameSync(file+'.tmp',file)
}
export async function hub(name,args) {
  const r=await portal('tools/call',{name:'event-hub_'+name,arguments:args})
  if(r.isError) throw Error('Event Hub: '+name)
  return JSON.parse(r.content[0].text)
}

// 担当の選択、試行、失効は Event Hub が管理する。発行応答を失っても同じ key で復元できる。
export async function step(key,{title,body,capability='general',reviewOf},call=hub,root=dir) {
  assert(title.length>0 && title.length<=80 && body.length>0 && body.length<=4000)
  const id=hash([key,title,body,capability,reviewOf])
  const file=root+'/'+id+'.json'
  const saved=existsSync(file)?read(file):{}
  if(saved.final) return saved.final
  const task=saved.taskId
    ?await call('tasks_status',{taskId:saved.taskId})
    :await call('tasks_submit',{key:id,title,body,capability,...(reviewOf?{reviewOf}:{})})
  assert(task.taskId && (!saved.taskId || saved.taskId===task.taskId))
  if(['waiting','working'].includes(task.state)) {
    if(!saved.taskId) save(file,{key,taskId:task.taskId})
    return null
  }
  assert(['done','failed','cancelled'].includes(task.state))
  if(task.state==='done') assert(task.agent && task.requestId && task.data?.requestId===task.requestId && task.data.result==='done')
  save(file,{key,taskId:task.taskId,final:task})
  return task
}
// 判定対象は変更不能な成果物の識別子。説明中に現れる承認語だけでは通さない。
export function approved(summary,revision) {
  if(typeof summary!=='string' || !/^[0-9a-f]{40}$/.test(revision)) return false
  const lines=summary.split(/\r?\n/).map(s=>s.trim()).filter(s=>/^VERDICT\b/i.test(s))
  return lines.length===1 && lines[0]==='VERDICT APPROVE '+revision
}
