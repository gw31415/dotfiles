# 複数エージェントの引き継ぎ

常設 checkout と統合先は統合担当一人が所有する。作業者には役割名、対象パス、基準コミット、許可したテストだけを渡す。worktree は権限境界ではない。信頼範囲が異なる作業者には権限を分離した環境とレビュー済みの Git データだけを渡す。

1. 統合担当がローカルの調整専用ブランチを一つ用意し、専用 worktree で `claims/<id>.md` を下の形式でコミットする。調整ブランチの書き手は統合担当だけ。既存の claimed、review、blocked とパスや生成元が重なる依頼は待機。config と対応 lock・locks/、スキルと目録など同時に変わる対象は一人にまとめる。作業者は確定した claim コミットを受け取ってから開始する。
2. 同じ基準から一人一ブランチ、一つの worktree を割り当てる。実際のパスは専用の空き場所を使う。

```sh
git worktree add -b work/restore-01 ../restore-01 "$BASE"
git -C ../restore-01 status --short
git show "$CLAIM:claims/restore-01.md"
```

3. 作業者は許可されたファイルだけを変更し、テストは一時 HOME で行う。実機の mise 設定、認証情報、会話ログ、個人スキルをコピー・共有しない。テスト結果と差分の SHA を統合担当へ返す。担当は記録を review または blocked に更新し、次の担当にはそのコミットを渡す。
4. 統合担当が `git diff --name-status "$BASE" "$HEAD_SHA"` と本文を確認し、統合先の最新状態でテストを再実行する。統合は一件ずつ。範囲外の変更や競合は再割り当て。承認を要する変更は所有者の判断まで blocked に保つ。マージと実機適用、公開は別々に承認する。
5. 統合 SHA または中止理由を記録し released をコミットする。放置された claim も自動失効させない。旧担当の停止、未コミット差分の保全、引き継ぎを確認してから解放する。作業ツリーやブランチを自動削除しない。

```text
schema = 1
id = restore-01
owner = bootstrap
state = claimed
base = <sha>
branch = work/restore-01
paths = bootstrap, restore/mac.py, tests/bootstrap.py
skills_base = <sha>
skills_path = claude/plugins/dev/skills/no-backup-under-git
skills_checked = pending
head = pending
tests = pending
unverified = native macOS
next = run isolated tests
release = pending
```

この記録は調整ブランチだけに残す。ホストの秘密、ログ全文、個人名、私的な会話への参照は書かない。常駐サービスや自動マージは使わない。


## 作業者が同じスキルを読む

検査対象をコミットし、調整担当が配った skills_path と検査対象の完全な SHA を両者で使う。対象 worktree のルートで以下を実行する。DOTFILES_PYTHON は入口と同じく確認済みの絶対パスを指定する。目録・全ローカルプラグインに未コミットの変更があれば停止する。出力の checkout、HEAD と claim を照合する。

```sh
test "$(git rev-parse HEAD)" = "$SKILLS_SHA" &&
  sh claude/skills-check.sh --revision "$SKILLS_SHA" &&
  git ls-tree -r "$SKILLS_SHA" -- "$SKILLS_PATH" &&
  git show "$SKILLS_SHA:$SKILLS_PATH/SKILL.md"
```

Claude Code と Codex の両作業者に同じ `git show` で本文とそこから参照するファイルを読むよう指示する。skills_checked に SHA と読んだ相対パスを残す。これは原本の照合で、クライアントの自動検出は別検収。個人リンクを張り替えず、常設 checkout の mise タスクを作業者の検査に使わない。
