import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {judge,notify,TITLE} from './watch.mjs'

const DAY=86400e3, now=Date.parse('2026-12-30T05:47:00Z')
const week=(i,over={})=>({
  period:{from:new Date(now-(i+1)*7*DAY).toISOString(),to:new Date(now-i*7*DAY).toISOString(),collectedAt:new Date(now).toISOString(),stale:false},
  direct:{calls:100,parallelPairs:10}, codemode:{calls:300,executes:100,loneCalls:30}, unknown:{calls:0,sessions:[]}, ...over})
const loud=week(0,{codemode:{calls:300,executes:100,loneCalls:31}})

test('目安ちょうどは目立たず、どちらかを超えれば目立つ',()=>{
  assert.deepEqual(judge([week(0)],0).lines,[])
  assert.equal(judge([loud],0).notable,true)
  const pairs=judge([week(0,{direct:{calls:100,parallelPairs:11}})],0)
  assert.equal(pairs.notable,true)
  assert.match(pairs.lines[0],/2026-12-23〜2026-12-30.*11 組/)
})
test('収集の停止と分からない番号は、目立たなくても知らせる',()=>{
  const r=judge([week(0,{unknown:{calls:3,sessions:['x']}, period:{...week(0).period,stale:true}})],0)
  assert.equal(r.notable,false)
  assert.equal(r.lines.length,2)
  assert.match(r.lines[1],/番号を覚え直す/)
})
test('4 週続けて目立たないときだけ、止めてよいと知らせる',()=>{
  const weeks=[0,1,2,3].map(i=>week(i))
  assert.match(judge(weeks,0).lines[0],/止めてよい/)
  assert.deepEqual(judge(weeks.with(2,{...loud,period:weeks[2].period}),0).lines,[])
  assert.deepEqual(judge(weeks.with(3,week(3,{direct:{calls:0,parallelPairs:0},codemode:{calls:0,executes:0,loneCalls:0}})),0).lines,[])
  assert.deepEqual(judge(weeks,now-27*DAY).lines,[]) // 溜め始める前の週は数えない
})

function fake(issues,view) {
  const calls=[]
  return {calls,gh:(...a)=>{
    calls.push(a)
    if(a[0]==='api') return JSON.stringify(issues)
    if(a[1]==='view') return JSON.stringify(view)
    return 'https://example.invalid/1\n'
  }}
}
const ours={number:7,title:TITLE,html_url:'u'}
const did=f=>f.calls.map(c=>c[1]).filter(c=>['create','comment','close'].includes(c))
test('イシューは 1 つだけ開き、続けば書き足し、収まれば閉じる',()=>{
  const opt={branch:'gpt/abc',notable:true,today:'2026-12-30'}
  let f=fake([{number:1,title:'ほか'}])
  notify(['ずれ'],{...opt,gh:f.gh})
  assert.deepEqual(did(f),['create'])
  const args=f.calls.at(-1)
  assert.equal(args[args.indexOf('--label')+1],'job-failure')
  assert.match(args.at(-1),/gpt\/abc/)
  assert.doesNotMatch(args.at(-1),/actions\/runs/) // 実行の URL があると Codex の調査に回る

  f=fake([ours],{body:'(usage.mjs watch、2026-12-23)',comments:[]})
  notify(['ずれ'],{...opt,gh:f.gh})
  assert.deepEqual(did(f),['comment'])
  f=fake([ours],{body:'',comments:[{body:'(usage.mjs watch、2026-12-30)'}]})
  notify(['ずれ'],{...opt,gh:f.gh})
  assert.deepEqual(did(f),[])

  f=fake([ours]); notify([],{...opt,gh:f.gh}); assert.deepEqual(did(f),['close'])
  f=fake([]); notify([],{...opt,gh:f.gh}); assert.deepEqual(did(f),[])
})

test('usage.mjs watch --dry は溜めたログから判定し、つなぎ直した番号に気づく',()=>{
  const home=mkdtempSync(join(tmpdir(),'mcp-usage-'))
  try {
    const dir=join(home,'.local/state/mcp-usage'), t=Date.now()
    mkdirSync(dir,{recursive:true})
    const row=(session,ago,d=10)=>({id:`${session}${ago}`,t:t-ago,d,session,tool:'rex_exec',client:'claude-code'})
    const run=rows=>{
      writeFileSync(join(dir,'rows.json'),JSON.stringify({rows,others:{},since:t-8*DAY,collectedAt:t}))
      const p=spawnSync(process.execPath,[new URL('./usage.mjs',import.meta.url).pathname,'watch','--dry'],{encoding:'utf8',env:{...process.env,HOME:home}})
      assert.equal(p.status,0,p.stderr)
      return JSON.parse(p.stdout)
    }
    const H=3600e3
    const lone=run([row('XqJafagG',5*H),row('XqJafagG',3*H),row('br4jTFg2',4*H)])
    assert.deepEqual([lone.notable,lone.codemode.loneCalls,lone.direct.calls],[true,2,1])
    // 片方だけ変わったら、同じ時期のもう片方から推して残す
    const one=run([row('XqJafagG',5*H),row('XqJafagG',1*H),...[4,3,2].map(h=>row('newdirec',h*H))])
    assert.deepEqual([one.unknown.calls,one.direct.calls],[0,3])
    assert.deepEqual(JSON.parse(readFileSync(join(dir,'sessions.json'),'utf8')),{newdirec:'direct'})
    // 両方が一度に変わったら分からないと知らせる
    const both=run([row('aaaaaaaa',3*H),row('bbbbbbbb',2*H)])
    assert.equal(both.unknown.calls,2)
    assert.match(both.lines[0],/番号を覚え直す/)
  } finally { rmSync(home,{recursive:true,force:true}) }
})

test('notify finds the existing issue after a full page of unrelated results',()=>{
  const pages=[]
  const f=fake([ours],{body:'',comments:[]})
  const gh=(...args)=>{
    if(args[0]!=='api') return f.gh(...args)
    const page=new URL(args[1],'https://example.invalid/').searchParams.get('page') ?? '1'
    pages.push(page)
    if(page==='1') return JSON.stringify(Array(100).fill({...ours,pull_request:{}}))
    assert.equal(page,'2')
    return f.gh(...args)
  }
  notify(['alert'],{gh})
  assert.deepEqual(pages,['1','2'])
  assert.deepEqual(did(f),['comment'])
})
