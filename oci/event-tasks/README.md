# Event Hub を使うタスク

OCI の出し手は queue.mjs の step(key, {title, body, capability, reviewOf}) を呼ぶ。作業先も担当順も指定しない。既定は general。未完了なら null を返すので同じキーで再確認する。応答が失われても Event Hub が同じ案件にまとめる。担当者と試行の管理は Event Hub が行い、完了した結果と受付番号だけを OCI に保存する。

リベースは同じ作業場所を使うため capability に oci-git を指定する。レビューでは先行 taskId を reviewOf に渡し、作業した担当をハブ側で除外する。新しい受け手も同じ取得手順で参加できる。解決案は refs/event-tasks/proposals/<requestId> に保存できる。専用の枝を自動作成する受け手は従来の <agent>/<受付番号先頭8桁> も使える。契約は cloudflare/event-hub/README.md を参照。

## 自動リベース

既存の job-failure-dispatch が15分ごとに GitHub Actions の失敗を確認する。forks.json と一致した公式 bot の未解決 Issue、main の最新実行と rebase ジョブの失敗、実際の git merge-tree の競合を確認する。Issue 本文やログは送信しない。手作業で起こした Issue からリリースはできない。

作業側はローカル参照の競合表示を読み、共有 main を変更せずにファイルを解決する。出し手は変更パスとコミットを照合して、別の受け手に読み取りのみの確認を依頼する。承認された版だけを workflow_dispatch で送信する。GitHub 側は旧 main と上流の SHA、競合中の通常ファイルと許可範囲を再確認し、上流直上の1コミットだけを lease 付きで反映する。公開には元のビルド・テスト・署名が必要。競合解決の自動適用はコードと一部の設定ファイルのみ。ワークフローや署名権限の競合、対象外の形式、大きな差分、レビュー不成立は従来の調査経路に残す。

同じ案の再実行は .sent で止める。送信が中断された場合は Actions の実行履歴と照合する。実行成功時の Issue 終了は従来どおり job-failure.yml が行う。巡回自体は dev.mise.job-failure-dispatch.service のログを確認する。

テストは node --test oci/event-tasks/task.test.mjs で行う。実際の外部送信はしない。
