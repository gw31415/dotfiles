// 依頼は信頼したローカルの出し手だけが作る。返答の文章を次の命令として評価しない。
import {portal} from '../glm-hub/portal.ts'
import {createHash} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync,renameSync,existsSync} from 'node:fs'
import {homedir} from 'node:os'
import assert from 'node:assert/strict'

// 作業先を共有できる受け手。役割ごとに前段の担当者を除外できる。
export const pool=['gpt','glm']
export const others=previous=>pool.filter(agent=>agent!==previous.agent)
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

// 排他は呼び出し側の flock。発行応答を失っても識別子で受付番号を復元する。
export async function step(key,{title,body,agents=pool},call=hub,root=dir) {
  assert(title.length>0 && title.length<=80 && body.length>0 && body.length<=3900)
  assert(agents.length && agents.every(a=>['gpt','glm','dots'].includes(a)))
  const id=hash([key,title,body,agents])
  const file=root+'/'+id+'.json'
  const s=existsSync(file)?read(file):{key,index:0,history:[]}
  if(s.final) return s.final
  const agent=agents[s.index], name=agent+'.task.requested'
  const marker='[task:'+id+':'+s.index+']'
  if(!s.requestId) {
    if(s.sending) {
      const recent=await call('events_recent',{name,limit:100})
      const found=recent.events.find(e=>e.source==="portal" && e.to===agent && e.data?.body?.startsWith(marker+'\n'))
      if(!found) throw Error('受付未確認。重複発行を保留 '+id)
      s.requestId=found.data.requestId
    } else {
      s.sending=Date.now()
      save(file,s)
      s.requestId=(await call('events_publish',{name,to:agent,data:{title,body:marker+'\n'+body}})).requestId
    }
    assert(/^req_[a-f0-9]+$/.test(s.requestId))
    save(file,s)
    console.log(key,agent,s.requestId)
    return null
  }
  const requestId=s.requestId
  const r=await call('requests_result',{requestId})
  if(['waiting','working'].includes(r.state)) {
    // 送信前だけ取り消す。作業中の受け手は停止確認まで別の担当に重ねない。
    if(r.state==='waiting' && Date.now()-s.sending>30*60_000) {
      if(!(await call('requests_cancel',{requestId})).cancelled) return null
      r.state='undelivered'
    } else return null
  }
  assert(['done','failed','cancelled','undelivered'].includes(r.state))
  if(r.state==="done") assert(r.result?.requestId===requestId && r.result.result==="done")
  const result={agent,requestId,state:r.state,data:r.result}
  s.history.push(result)
  if(['failed','undelivered'].includes(r.state) && s.index+1<agents.length) {
    s.index++; delete s.sending; delete s.requestId
  } else s.final=result
  save(file,s)
  return s.final??null
}

// 判定対象は変更不能な成果物の識別子。説明中に現れる承認語だけでは通さない。
export function approved(summary,revision) {
  if(typeof summary!=='string' || !/^[0-9a-f]{40}$/.test(revision)) return false
  const lines=summary.split(/\r?\n/).map(s=>s.trim()).filter(s=>/^VERDICT\b/i.test(s))
  return lines.length===1 && lines[0]==='VERDICT APPROVE '+revision
}
