# 複数エージェントの引き継ぎ

担当・合格条件・途中の記録・差し戻し・次の担当は、イベントハブの共通の受付 1 か所に置く ([event-hub](../cloudflare/event-hub/README.md#作業の依頼))。調整用のブランチや手書きの引き継ぎ宣言は作らない。

- 渡す側は `tasks_submit` に、目的・対象・守ることを body に、受け取る人から見た結果を checks に分けて書く。実装の前に調べるべきものは `investigate: true` を付ける。分かったことは findings として次の担当に渡る。
- 担当は `tasks_claim` で取り、条件を確かめるたび、方針を決めるたびに `tasks_renew` で記録する。続けられなくなったら `handoff` で返す。次の担当は progress・history・artifacts から始める。
- 渡した側は `tasks_status` を読み、`review` なら実物を確かめて `tasks_verdict`、`asking` なら `tasks_answer` を返す。自分で確かめるまで完了と言わない。
- 会話の中で終わる作業は登録しない。

## 並行して編集するとき

- 同じ基準のコミットから、一人一ブランチ・一つの worktree で作業する。worktree は権限境界ではないので、信頼範囲が異なる作業者には権限を分けた環境を使う。
- 設定と対応する lock・locks/、スキルと目録のように同時に変わるものは、1 件の依頼にまとめる。同じファイルに触る依頼は、前の依頼が終わってから出す。
- 統合は一件ずつ。`git diff --name-status "$BASE" "$HEAD_SHA"` で範囲を見て、統合先の最新状態でテストを回し直す。
- 実機の mise 設定・認証情報・会話ログ・個人スキルをコピーしない。未コミットの差分を保全するまで、作業ツリーやブランチを消さない。

ローカルの引き継ぎ資料が要るときは、ホーム直下ではなく `$XDG_STATE_HOME/dotfiles/handoff/` (未設定なら `~/.local/state`) に置く。

## 作業者が同じスキルを読む

検査対象をコミットし、依頼の本文で渡した skills_path と検査対象の完全な SHA を両者で使う。対象 worktree のルートで以下を実行する。DOTFILES_PYTHON は確認済みの絶対パスを指定する。目録・全ローカルプラグインに未コミットの変更があれば停止する。出力の checkout と HEAD を照合する。

```sh
test "$(git rev-parse HEAD)" = "$SKILLS_SHA" &&
  sh claude/skills-check.sh --revision "$SKILLS_SHA" &&
  git ls-tree -r "$SKILLS_SHA" -- "$SKILLS_PATH" &&
  git show "$SKILLS_SHA:$SKILLS_PATH/SKILL.md"
```

Claude Code と Codex の両作業者に同じ `git show` で本文とそこから参照するファイルを読むよう指示する。途中の記録 (decisions) に SHA と読んだ相対パスを残す。これは原本の照合で、クライアントの自動検出は別検収。個人リンクを張り替えず、常設 checkout の mise タスクを作業者の検査に使わない。
