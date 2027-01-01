---
name: agent-harness
description: 複数エージェントで並行編集、引き継ぎ、確認待ち、Rex の状態確認、Mac 操作前の起床を行うときに使う。自己申告で完了にせず、使える機械的な入口と検証を選ぶ。
---
実行場所: oci

## 全担当者の容量管理（Mac・OCI）

- 着手・再開・大きな処理の前後に df -h で対象ボリュームと一時領域を確認。必要量と余裕がないときは先に ~/.config/mise/files/agent-space sweep。並列複製を避け、空きに収まる単位に分ける。
- ビルドや検証は ~/.config/mise/files/agent-space run sh -c '…' で前景実行。再生成可能な中間物だけを "$AGENT_SCRATCH" に向ける。子を待つ。常駐プロセスや唯一の成果を置かない。終了時に消え、強制終了後も毎時回収する。
- 成果は最初から本来の作業先へ。中断に備え同じ作業ID・作業ツリーで続行し、再試行ごとにコピーを増やさない。必要な途中成果は同じ保存先に原子的に更新し、許可された範囲で小刻みにGitへ記録。未公開の秘密を含めない。
- 成否を問わず終了時に子・セッション・中間生成物を片付ける。保存と差分を検証し、完了した一時worktreeも撤去する。他担当分も同じ基準で扱い、経過時間やフラグだけで未保存差分・履歴・原本を消さない。残件は再開時に照合する。

## 作業を別のエージェントに渡す・引き継ぐ

イベントハブの共通の受付 (Amas MCP の `event-hub_tasks_*`) を使う。段階・上限・差し戻しはハブが守るので、自分で見回りや再試行を組まない。

1. `tasks_submit`: key (同じ用件なら同じ値)・title・body (目的・対象・守ること)。`capability` は `gpt`・`glm`、OCI の Git 作業なら `oci-git`、誰でもよければ省く。
2. `checks` に合格条件を 1〜5 個。「テストが通る」ではなく、受け取る人から見た結果と確かめ方を書く。条件を付けられない相談だけ省く。
3. 誰が確かめるか: 自分で見るなら `verify: "submitter"` (既定)、別の担当に見せるなら `"other"` と `verifyCapability` (`capability` が `gpt` なら `oci-git` など)。作業した担当は自分の成果を確かめられない。
4. 原因が分からない・広い変更は `investigate: true`。送信・公開・作成を含む作業は body に `tasks_operation` を使うよう書く。
5. `tasks_status` を `waitSeconds: 25` で読む。`review` は成果物 (artifacts の repo・commit) を実物で確かめて `tasks_verdict`、`asking` は `tasks_answer`。待つ上限は自分で決め、切れたら `tasks_cancel`。
6. 確かめて違っていたら、ok: false と再現のしかたを返す。新しい依頼を出し直さない。条件の不足に気づいたら、次の依頼の checks に足す。

取った側は、条件を確かめるたびに `tasks_renew` で記録し、期限までに終わらなければ `handoff` で返す。契約の全部は dotfiles の `~/.config/mise/cloudflare/event-hub/README.md` の「作業の依頼」。

詳細と適用範囲は dotfiles の `~/.config/mise/oci/agent-jobs/README.md` を読む。OCI への入り方は `reach`。

- 着手前に該当スキルと根拠を読み、`research-before-implementation` の着手判定を通す。許可・安全の規則は変更しない。
- 同じリポジトリを複数の担当が編集するときだけ、実行係が案件ごとの worktree を用意する。未保存・未取り込みの変更は強制削除しない。
- Mac の Rex は公式の既存 Amas MCP 経路、OCI CLI からは `mac-rex`。画面経由でスリープの可能性が残る場合は GUI 操作前に `mac-rex --display` を通す。直接呼べる別の GUI コネクタにはこのガードが掛からない。
- Rex の状態は観測。案件の合否は同じコミットの独立した検証から得る。実際の本番反映は配信版まで照合する。
- 管理者権限を共有するクライアントに「権限を分離した」と報告しない。公開・課金・権限変更はこのハーネスで許可されない。
