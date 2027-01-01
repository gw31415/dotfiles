# OCI エージェントハーネス

既存の Amas MCP は信頼済みの操作経路。エージェント間の引き継ぎと完了判定は別にする。最初は使い捨て案件で試す。既存の常駐・公開先・承認規則を変更しない。

OpenCode では Claude API を利用できない。Claude を使う作業は Claude Code に振り分ける。

| 実行できる検査 | 入口 | 保証しないこと |
|---|---|---|
| 合格条件・途中の記録・差し戻し・上限・二重実行の防止 | イベントハブの共通の受付 (`tasks_*`、[event-hub](../../cloudflare/event-hub/README.md#作業の依頼)) | 証拠の文章が本当かどうか。別の担当か出し手が確かめる |
| Rex の稼働・入力待ち | `dotops rex-observe` | 成功、失敗、Ama の承認待ちの判定 |
| 並行編集の分離 | `dotops agent-worktree` | 同じ Unix ユーザーの権限分離。実行係が選んだ信頼済み repo と環境だけで、非特権ユーザーとして実行する |
| Mac の起床 | Amas MCP の tailnet-relay の標準 `server=mac` と OCI の `mac-rex` | 別名やアドレスを直接渡した Rex 呼び出し、別の GUI コネクタの制御 |

追加の自動化は「入力・入口・権限・外から確認できる証拠・重複時の動作」を先に決め、使い捨てテストから増やす。新しい操作は信頼済みの実行器に固定する。モデルが渡したコマンド文字列を実行しない。公開操作はイベントの再送だけでやり直さず、対象コミットと現在配信中の版を先に確認する。

- Rex のイベント: https://www.superlogical.com/rex/docs/reference/events
