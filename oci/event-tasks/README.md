# Event Hub を使うタスク

OCI の出し手は queue.mjs の step(key, spec) を呼ぶ。spec は tasks_submit の引数 (title・body・capability・checks・verify など)。作業先も担当順も指定しない。終わっていなければ null を返すので、同じキーで再確認する。応答が失われても Event Hub が同じ案件にまとめる。担当・試行・確認と差し戻しは Event Hub が管理し、終わった結果だけを OCI に保存する。

二度すると困る操作は once({taskId, key, find, act}) で行う。直前に Event Hub に記録し、途中で切れて結果が分からないときは、外の状態 (find) を見てから決める。契約は cloudflare/event-hub/README.md を参照。

## 自動リベース

既存の job-failure-dispatch が15分ごとに GitHub Actions の失敗を確認する。forks.json と一致した公式 bot の未解決 Issue、main の最新実行と rebase ジョブの失敗、実際の git merge-tree の競合を確認する。Issue 本文やログは送信しない。手作業で起こした Issue からリリースはできない。

依頼は 1 件で、合格条件 (対象だけの変更・独自機能・上流の変更・不審なコード) を付けて出す。作業側はローカル参照の競合表示を読み、共有 main を変更せずにファイルを解決する。作業した担当とは別の担当が条件ごとに読み取りで確かめ、違えば 1 回だけ作業に戻る。全部確かめられたコミットだけを、出し手が変更パスを照合してから workflow_dispatch で送信する。GitHub 側は旧 main と上流の SHA、競合中の通常ファイルと許可範囲を再確認し、上流直上の1コミットだけを lease 付きで反映する。公開には元のビルド・テスト・署名が必要。競合解決の自動適用はコードと一部の設定ファイルのみ。ワークフローや署名権限の競合、対象外の形式、大きな差分、確認の不成立は従来の調査経路に残す。

同じ案の送信は once で 1 回にする。送信が中断された場合は Actions の実行履歴と照合する。実行成功時の Issue 終了は従来どおり job-failure.yml が行う。巡回自体は dev.mise.job-failure-dispatch.service のログを確認する。

テストは node --test oci/event-tasks/task.test.mjs で行う。実際の外部送信はしない。
