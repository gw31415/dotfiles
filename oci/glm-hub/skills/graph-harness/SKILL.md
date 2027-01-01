---
name: graph-harness
description: 受付 (cloudflare/event-hub) そのものの直し方
---

確かめを通ると自動で本番と main に入る。

- 先に test/cases.json の末尾に、失敗を再現する場面を 1〜3 個足し (前からの場面は変えない)、node --test test/cases.test.ts で足した場面だけが落ちるのを見る。
- hub/board.ts か hub/progress.ts だけを最小の差で直し、node --test test/*.test.ts を全部通す。場面だけを足して守りを強くする仕事なら、hub/ は変えない。
- 上限の値と数え方、合否の判定、持ち主の確かめ、作った担当に確かめさせない決まり、表の形には触れない。要るなら moot で終え、findings に案を書く。
- 場面と直しは公開される。依頼の番号、リポジトリや人の名前、URL を書かない。
