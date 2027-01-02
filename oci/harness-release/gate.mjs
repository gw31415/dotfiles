// 受付の自動改善の案を、機械で通すか止めるか決める。モデルの説明は読まず、差分と試験の結果だけを見る。
// ここと release.mjs、試験、judge.ts・flow.ts・caps.ts は自動では変わらない (ALLOWED に無い)。
import {execFile} from 'node:child_process'
import {cpSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {isDeepStrictEqual,promisify} from 'node:util'
import {randomInt} from 'node:crypto'
import {tmpdir} from 'node:os'
import path from 'node:path'

const run=promisify(execFile)
export const HUB='cloudflare/event-hub/'
export const CASES=HUB+'test/cases.json'
/** 自動で変えてよいもの。場面は足すだけ。ほかは案を残して知らせる。 */
export const ALLOWED=new Set([CASES,HUB+'hub/board.ts',HUB+'hub/progress.ts'])
export const MAX_LINES=120, MAX_NEW_CASES=3

// 足しても消しても止める行: 持ち主の確かめ、上限、合否、確かめる担当を分けること。
const GUARD=/\b(MAX_\w+|DEFAULT_\w+|LEASE_MS|REST_MS|judge|avoid|makers|own|trusted|solo|goesBack)\b|\bcheck(Flow)?\(/
// 確かめた記録は、読むのと空に戻すのはよく、書き込むのと、空に戻す所を減らすのは止める。
const CLEARS=/\bverified: \{\}/, SETS=/\bverified\b(\[[^\]]*\])?(\.\w+)*\s*(:|=(?![=>]))/
// 足したら止める行: 外とのやりとり、動く環境、保存する表の形、行を消すこと。
const REACH=/\b(import|require|fetch|eval|Function|globalThis|self|process|navigator|WebSocket|setTimeout|setInterval|Reflect|Proxy|WebAssembly)\b/, SECRET=/\b(env|secret|token|password|authorization)\b/i
const TABLE=/\b(create|alter|drop|delete|insert|replace\s+into|truncate|pragma|attach|vacuum)\b/i
// 公開リポジトリに入れてはいけないもの。
const PRIVATE=/\b(req|task|claim)_[0-9a-f]{8,}|[\w.+-]+@[\w-]+\.\w+|https?:\/\/|\/(home|Users)\/|\b\d{1,3}(\.\d{1,3}){3}\b|\b[0-9a-f]{32,}\b/i

/** 場面の差。前からある場面は 1 文字も変えられない。足した場面を返す。 */
export function addedCases(before,after) {
  let old,now
  try {old=JSON.parse(before);now=JSON.parse(after)} catch {throw Error('scenes')}
  if(!Array.isArray(now) || !isDeepStrictEqual(now.slice(0,old.length),old)) throw Error('scenes')
  const added=now.slice(old.length)
  if(!added.length || added.length>MAX_NEW_CASES) throw Error('no-scene')
  const names=now.map(c=>c?.name)
  if(names.some(n=>typeof n!=='string' || !n || n.length>120 || /[\r\n]/.test(n)) || new Set(names).size!==names.length) throw Error('scenes')
  return added
}

/** 差分だけで分かる悪い所。files は [{status,path}]、patch は -U0 の差分、cases は場面の前と後。 */
export function screen({files,patch,cases,privateNames=[]}) {
  const bad=new Set()
  if(files.some(f=>!ALLOWED.has(f.path) || f.status!=='M')) bad.add('range')
  let added=[]
  try {added=addedCases(cases.before,cases.after)} catch(e) {bad.add(e.message)}
  const lines=patch.split('\n').filter(l=>/^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l))
  if(lines.length>MAX_LINES) bad.add('size')
  const clears=sign=>lines.filter(l=>l[0]===sign && CLEARS.test(l)).length
  if(clears('-')>clears('+')) bad.add('guard')
  for(const l of lines) {
    // 前からあった読み込み元から、名前を足し引きするだけの行。
    const from=l.match(/^[+-]import \{[^}]*\} from ("\.\/[\w-]+\.ts");$/)?.[1]
    if(from && lines.some(m=>m[0]==='-' && m.startsWith('-import ') && m.endsWith(' from '+from+';'))) continue
    if(GUARD.test(l) || (l[0]==='-'?/\bcovers\b/:SETS).test(l.replace(CLEARS,''))) bad.add('guard')
    if(l[0]==='+' && (REACH.test(l) || SECRET.test(l))) bad.add('reach')
    if(l[0]==='+' && TABLE.test(l)) bad.add('table')
  }
  const text=lines.filter(l=>l[0]==='+').join('\n')+JSON.stringify(added)
  if(PRIVATE.test(text) || privateNames.some(n=>new RegExp('(^|[^\\w-])'+n.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'($|[^\\w-])','i').test(text))) bad.add('private')
  // 直しの無い、場面だけの案は、守りを強くするもの (hardens で確かめる)。
  return {bad:[...bad],added:added.map(c=>c.name),only:!files.some(f=>f.path!==CASES)}
}

/** 確かめた担当が、作った担当と違うこと。受付の記録から見る。 */
export function verifiedByOther(task) {
  const made=new Set((task.history??[]).filter(h=>h.stage==='work').map(h=>h.agent))
  return made.size>0 && !!task.checks?.length && !task.remaining?.length &&
    task.checks.every(c=>c.verified?.ok && c.verified.by && !made.has(c.verified.by))
}

// ---- 試験 ----
/** TAP の一番外の行だけを読む。 */
export function outcomes(tap) {
  return new Map([...tap.matchAll(/^(not )?ok \d+ - (.*?)(?: # .*)?$/gm)].map(m=>[m[2].replace(/\\(.)/g,'$1'),!m[1]]))
}
/** 案のコードは、読めるのが自分の木だけで、書くことも通信も子プロセスもできない形で動かす。 */
export async function runTest(tree,file,{seed=0,timeout=90_000}={}) {
  const args=['--permission','--allow-fs-read='+tree+'/*','--disable-warning=ExperimentalWarning','--test-reporter=tap','test/'+file]
  const out=await run(process.execPath,args,{cwd:tree,timeout,killSignal:'SIGKILL',maxBuffer:32<<20,env:{PATH:'/usr/bin:/bin',TZ:'UTC',SEED:String(seed)}})
    .then(r=>({ok:true,...r}),e=>({ok:false,stdout:e.stdout??'',stderr:e.stderr??''}))
  return {ok:out.ok,names:outcomes(out.stdout),stdout:out.stdout}
}
export async function withTree(source,fn) {
  const root=mkdtempSync(path.join(tmpdir(),'harness-')), tree=path.join(root,'hub')
  try {
    mkdirSync(tree)
    for(const f of ['hub','src','test','package.json','tsconfig.json','cloudflare.config.ts']) cpSync(path.join(source,f),path.join(tree,f),{recursive:true})
    return await fn(tree)
  } finally {rmSync(root,{recursive:true,force:true})}
}

/** before と after は cloudflare/event-hub の木。足した場面が今の版で落ち、案では全部が通ることを確かめる。 */
export async function prove({before,after,cases,added,modules}) {
  const now=await withTree(before,async tree=>{
    writeFileSync(path.join(tree,'test/cases.json'),cases)
    return (await runTest(tree,'cases.test.ts')).names
  })
  if(added.some(n=>now.get(n)!==false)) return ['not-reproduced']
  if([...now].some(([n,ok])=>!ok && !added.includes(n))) return ['base-broken']
  return withTree(after,async tree=>{
    const bad=new Set(), files=readdirSync(path.join(tree,'test')).filter(f=>f.endsWith('.test.ts'))
    for(const f of files) {
      const r=await runTest(tree,f,{seed:randomInt(1,1e9)})
      if(!r.ok || !r.names.size || [...r.names.values()].includes(false)) bad.add(f==='invariants.test.ts'?'invariant':'tests')
      if(f==='cases.test.ts' && added.some(n=>r.names.get(n)!==true)) bad.add('tests')
    }
    if(modules) {
      // 生成した型 (cf workers types) は木に入っていないので、いま動いている場所のものを使う。
      symlinkSync(modules,path.join(tree,'node_modules'))
      cpSync(path.join(path.dirname(modules),'.cloudflare'),path.join(tree,'.cloudflare'),{recursive:true})
      await run(process.execPath,[path.join(modules,'typescript/bin/tsc'),'-p',tree],{cwd:tree,timeout:120_000})
        .catch(e=>{console.error(String(e.stdout||e.message).slice(0,2000));bad.add('types')})
    }
    return [...bad]
  })
}

/** 場面だけの案: 今の版で全部通り、探す係が見つけた気づけない壊れ方を、足した場面のどれかが見つけること。 */
export async function hardens({before,cases,added,found}) {
  const {again,apply}=await import('./scout.mjs')
  return withTree(before,async tree=>{
    const run=()=>runTest(tree,'cases.test.ts')
    writeFileSync(path.join(tree,'test/cases.json'),cases)
    // 途中で止まった試験は、そこまでが通っていても、通ったとは見なさない。
    const now=await run()
    if(!now.ok || added.some(n=>now.names.get(n)!==true)) return ['tests']
    for(const m of found) {
      const file=path.join(tree,m.file), source=readFileSync(file,'utf8'), broken=again(source,m)
      if(!broken) continue
      writeFileSync(file,apply(source,broken))
      const {names}=await run()
      writeFileSync(file,source)
      if(added.some(n=>names.get(n)===false)) return []
    }
    return ['no-catch']
  })
}

export const REASON={
  range:'自動で変えてよい範囲の外のファイルを変えている', guard:'上限・合否・確かめる担当を分ける守りの行に触れている',
  scenes:'前からある場面を変えたか消した、または形が違う', 'no-scene':'失敗を再現する場面を足していない (1〜3 個)', 'no-catch':'場面だけの案だが、見つかっているどの壊れ方にも気づけない',
  size:'変更が大きすぎる', reach:'外とのやりとりや動く環境に触れる行を足している', table:'保存する表の形や行の削除に触れる行を足している',
  private:'公開してはいけない名前や番号が入っている', 'not-reproduced':'足した場面が、今の版でも通る (失敗を再現していない)', 'base-broken':'今の版で前からの場面が落ちる',
  tests:'試験が通らない', invariant:'どんな順でも守ることの試験が通らない', types:'型の検査が通らない',
  unverified:'別の担当の確認が済んでいない', conflict:'今の main に当たらない', smoke:'入れた後の試しの依頼が終わらず、前の版に戻した',
}
