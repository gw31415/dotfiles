import {test} from 'node:test'
import assert from 'node:assert/strict'
import {codexPlan,zaiTickets,zaiWindows} from './usage.mjs'
test('同じ有効期限の券を残し、使用済みと期限切れを除く',()=>{
 const x={available:true,expireTime:'2026-12-22 23:59:59',recordId:42}
 const data={fiveHourResets:[x,x,{...x,available:false}],weekResets:[{...x,expireTime:'2026-12-01 23:59:59'}]}
 assert.deepEqual(zaiTickets(data,Date.parse('2026-12-18')),Array(2).fill({windowMinutes:300,expiresAt:'2026-12-22T15:59:59.000Z'}))
 assert.equal(zaiTickets(null,0),null)
})
test('月間回数と時間枠は別。残トークン実数は推測しない',()=>{
 const [a,b]=zaiWindows([{type:'TIME_LIMIT',unit:5,number:1,remaining:100},{type:'TOKENS_LIMIT',unit:3,number:5,percentage:12}])
 assert.equal(a.calendarMonths,1)
 assert.equal(b.remaining,null)
 assert.equal(b.windowMinutes,300)
 assert.equal(b.remainingPct,88)
})
test('共有枠を一度だけ数え、費用推定と実請求を分離',()=>{
 const r=codexPlan({usage:{secondary:{usedPercent:6},accountEmail:'omit'},resetCredits:{available:2,nextExpiresAt:'2027-02-01'}},{history:{costUSD:2,provenance:'listPriceEstimate'}})
 assert.equal(r.windows.length,1)
 assert.equal(r.windows[0].remainingPct,94)
 assert.equal(r.cost.chargedUSD,null)
 assert.equal(r.cost.estimatedApiUSD,2)
 assert.equal(r.resets.nextExpiresAt,'2027-02-01T00:00:00.000Z')
 assert(!JSON.stringify(r).includes('omit'))
 assert.equal(codexPlan(null,null).resets,null)
})
