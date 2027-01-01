# 共通の受付の自動改善

共通の受付 (`cloudflare/event-hub` の `tasks_*`) の失敗を、起きた日の次の朝に、自分で 1 つだけ直す仕組み。
main まで自動で入れるのは、この受付の直しだけ (Ama、2027-01-01)。

1. 毎日 4:23 (JST)、イベントハブが新しい失敗があるかを見る (定期実行 `harness-improve`、`cloudflare/event-hub/src/config.ts`)。
   あれば GPT に 1 件だけ頼み、無ければ何も出さない。この確認にモデルは使わない。
   - 数えるのは、終わった依頼のうち、失敗した・戻った・やり直しになったもの。1 つの依頼は 1 度しか数えないので、直せなかった失敗や
     止めた案は、同じ種類の失敗がまた起きるまで出し直さない。
   - 受け手の再起動や利用上限で一度止まっただけで終わったもの、試しの依頼 (category: testing)、改善そのものの失敗は数えない。
   - 前の改善がまだ進んでいる日は出さず、その日の失敗は次の日に回す。
   GPT は記録を読み、受付の決まりが原因のものを 1 つ選ぶ。無ければ何も変えずに終わる。
2. GPT は失敗を再現する場面を `test/cases.json` に足してから直す。GLM が別に確かめ、違えば GPT に戻る。
3. OCI のタイマー (30 分ごと) が案を取り、機械で確かめる (`gate.mjs`)。足した場面が今の版で落ち、案では全部の試験と型の検査が通ること。
   GPT は GitHub に送れない。main に入れるのはこのタイマーだけ。
4. 本番に入れ、試しの依頼を通す (`smoke.mjs`): 途中で入れ替わった依頼の続き、証拠の無い完了の拒否、差し戻し、GPT と GLM への依頼。
   通れば main に入れる。通らなければ Cloudflare に前の版を指し直す。受付は通らないので、受付が壊れていても戻る。

## 自動で変わるもの・変わらないもの

- 変わる: `hub/board.ts` と `hub/progress.ts` (依頼の進め方)、`test/cases.json` に足す場面。1 回に 1 件、120 行まで。
- 変わらない: 前からの場面と試験、合否の判定 (`judge.ts`)、流れの検査 (`flow.ts`)、上限 (`caps.ts`)、認証・秘密・送信、
  GPT と GLM の受け手とその制限、定期実行、この仕組み自身。上限・持ち主・確かめる担当を分ける行は、`board.ts` の中でも止める。
  止めた案は OCI の枝に残り、`job-failure` のイシューで知らせる。入れるかは Ama が決める。

案のコードは、自分の木を読むことしかできない形 (Node の `--permission`) で試す。どんな順でも守ることの試験
(`test/invariants.test.ts`) には毎回違う乱数を渡し、場面だけに合わせた直しを落とす。

## 見る・止める・戻す (OCI で)

| したいこと | コマンド |
| --- | --- |
| 最近したことを見る | `mise run harness:status` |
| 止める・続ける | `mise run harness:pause`・`mise run harness:resume` |
| 最後の自動改善を取り消す (main と本番の両方) | `mise run harness:undo` |

main に入ったものは `harness-improve:` で始まるコミット。2 回続けて戻したときは自分で止まり、イシューで知らせる。

## 試す

```sh
node --test oci/harness-release/*.test.mjs
oci/harness-release/run try <taskId>       # タイマーを待たずに、その依頼の案を扱う
oci/harness-release/run check <コミット>     # 案が通るか止まるかと、その理由だけを見る
oci/harness-release/run rehearse <コミット>  # 判定を飛ばして本番に入れ、試し、必ず前の版に戻す
```

## ほかの改善との分け方

- スキル: `self-improve` が Ama の指摘と自分の失敗から直す。
- リポジトリの設計: 定期実行 `design-check-*` が GPT の枝に案を残す。main に入れるかは Ama が決める。
- Code Mode の使い分け: 定期実行 `mcp-code-mode`。
