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

// 担当の選択、試行、確認と差し戻し、失効は Event Hub が管理する。発行応答を失っても同じ key で復元できる。
// spec は tasks_submit の引数 (key のほか)。終わっていなければ null。done は checks が全部確かめられたものだけ。
export async function step(key,spec,call=hub,root=dir) {
  const id=hash([key,spec]),file=root+'/'+id+'.json'
  const saved=existsSync(file)?read(file):{}
  if(saved.final) return saved.final
  const task=saved.taskId
    ?await call('tasks_status',{taskId:saved.taskId})
    :await call('tasks_submit',{key:id,...spec})
  assert(task.taskId && (!saved.taskId || saved.taskId===task.taskId))
  if(['waiting','working'].includes(task.state)) {
    if(!saved.taskId) save(file,{key,taskId:task.taskId})
    return null
  }
  // review と asking は出し手の返事が要る。無人の出し手は答えられないので、終わりとして返す。
  assert(['done','failed','cancelled','review','asking'].includes(task.state))
  if(task.state==='done') assert(!task.remaining?.length)
  save(file,{key,taskId:task.taskId,final:task})
  return task
}

// 二度すると困る操作を 1 回だけ行う。前回の結果が分からなければ、外の状態 (find) を見てから決める。
// 行ったら true、もう済んでいたら false、まだ見分けられなければ null。
export async function once({taskId,key,find,act},call=hub,now=Date.now()) {
  const op=(state,ref)=>call('tasks_operation',{taskId,key,state,...(ref?{ref}:{})})
  let begun=await op('begin')
  if(!begun.proceed) {
    if(begun.state!=='unknown') return false
    const found=await find(begun.at)
    if(found) {await op('done',found);return false}
    // 送った直後は一覧に出ないことがある。
    if(now-begun.at<2*60000) return null
    await op('absent')
    begun=await op('begin')
    assert(begun.proceed)
  }
  const ref=await act()
  await op('done',ref||undefined)
  return true
}
