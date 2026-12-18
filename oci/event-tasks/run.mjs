// 依頼文は登録済みの生成器で組み立てる。Issue の本文は受け取らない。
import {flows,handle} from './fork.mjs'
import assert from 'node:assert/strict'
const [repo,number]=process.argv.slice(2)
assert(/^\d+$/.test(number))
const flow=flows.find(f=>f.repo===repo)
if(flow && await handle(flow,number)) console.log('handled')
