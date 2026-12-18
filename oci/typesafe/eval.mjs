import {catalog,resolve} from './skills.mjs'
import assert from 'node:assert/strict'
const c=catalog()
const cases=[
 ['修正してmainに反映','git-workflow-by-stage research-before-implementation no-backup-under-git'],
 ['既存の処理を高速化して','research-before-implementation'],
 ['そのままpushして','git-workflow-by-stage'],
 ['これマージして','git-workflow-by-stage'],
 ['UIを改善して','apple-design-review research-before-implementation'],
 ['敵対的レビューして','adversarial-review'],
 ['この病気の治療をカードにして','create-medical-recall-cards'],
 ['Vimプラグインを実装して','vim-plugin-design git-workflow-by-stage'],
 ['OCIにデプロイ','reach'],
 ['さっきの続き、前段はGitのマージ','git-workflow-by-stage'],
 ['もうちょっと軽くして。対象はアプリの処理','research-before-implementation'],
 ['ありがとう',''],['1+1は？','']]
let misses=0,extra=0
for(const [state,want] of cases){
 const start=Date.now()
 const a=await resolve({state,allowTypeSafe:true},c)
 const got=a.matches.map(x=>x.name)
 const missing=want.split(' ').filter(x=>x&&!got.includes(x))
 misses+=missing.length
 if(!want)extra+=got.length
 console.log(a.mode,Date.now()-start,state,missing.length?missing:'ok',want?got.length:got)
 assert.equal(a.mode,'jev')
}
assert.equal(misses+extra,0)
