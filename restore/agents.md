# 複数エージェントの引き継ぎ

常設 checkout と統合先は統合担当一人が所有する。作業者には役割名、対象パス、基準コミット、許可したテストだけを渡す。worktree は権限境界ではない。信頼範囲が異なる作業者には権限を分離した環境とレビュー済みの Git データだけを渡す。

1. 統合担当がローカルの調整専用ブランチを一つ用意し、専用 worktree で `claims/<id>.md` を下の形式でコミットする。調整ブランチの書き手は統合担当だけ。既存の claimed、review、blocked とパスや生成元が重なる依頼は待機。config と対応 lock・locks/、スキルと目録など同時に変わる対象は一人にまとめる。作業者は確定した claim コミットを受け取ってから開始する。
2. 同じ基準から一人一ブランチ、一つの worktree を割り当てる。実際のパスは専用の空き場所を使う。 実装の委任は[調査と着手を分ける](#実装の委任は調査と着手を分ける)。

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

## 実装の委任は調査と着手を分ける

1. 統合担当は、通常の `claims/<id>.md` に `skills_path = claude/plugins/dev/skills/research-before-implementation` と、共有スキルの完全な `skills_base` を記す。割り当てた worktree・ブランチと claim の完全なコミット SHA を指定し、まず調査だけを渡す。作業者は出力の `dev:research-before-implementation` を明示して使い、調整側の Git から指定版の `SKILL.md` と必須参照を開く。ソース・設定・テストは編集せず、着手前記録を返す。
2. 統合担当は原文と対象版、操作例、合格・維持条件をレビューできたときだけ、調整用のローカルブランチで claim に `research = ready` と `research_record = claims/<id>.research.md` を記し、記録と同じコミットに固定する。記録の先頭は空行なしで次の項目を記し、空行の後にスキルの着手前記録本文を置く。claim と記録は通常のファイルとして置き、別の公開ブランチへは持ち出さない。

```text
schema = 1
id = restore-01
base = <コードの完全な SHA>
skills_base = <スキルの完全な SHA>
skills_path = claude/plugins/dev/skills/research-before-implementation
recorded_at = 2026-12-14T06:24:00Z
```

```sh
sh "$DOTFILES/claude/research-dispatch.sh" research "$WORKTREE" "$CLAIM_SHA" "$ID"
# 調査後は統合担当が固定した新しい READY_CLAIM_SHA を使う。
sh "$DOTFILES/claude/research-dispatch.sh" implement "$WORKTREE" "$READY_CLAIM_SHA" "$ID"
```

コードと調整用リポジトリが別なら、統合担当が指定した claim とスキルのある checkout のルートを第 5 引数に渡す。両リポジトリの Git オブジェクトを複製・共有する必要はない。

```sh
sh "$DOTFILES/claude/research-dispatch.sh" research "$APP_WORKTREE" "$CLAIM_SHA" "$ID" "$COORDINATOR"
sh "$DOTFILES/claude/research-dispatch.sh" implement "$APP_WORKTREE" "$READY_CLAIM_SHA" "$ID" "$COORDINATOR"
```

3. 統合担当は調査・実装の各出力と別に、信頼できる二つの checkout の所在・正確な引数を担当者に非公開で渡す。同じリポジトリで第 5 引数を省く場合、以下の読み出しでは `COORDINATOR` を `WORKTREE` と同じルートにする。担当者は同じコマンドを再実行し、コードは割り当て先でだけ照合する。コード側が汚れているなら両段階とも進まない。着手前記録がまだなければ調査だけ進められる。

```sh
# 出力の claim、skill-body、required-reference をそれぞれの REF に使う。
git -C "$COORDINATOR" --no-pager --no-replace-objects show "$CLAIM_REF"
git -C "$COORDINATOR" --no-pager --no-replace-objects show "$SKILL_BODY_REF"
git -C "$COORDINATOR" --no-pager --no-replace-objects show "$REQUIRED_REFERENCE"
# 実装段階では research-record も同じ調整側から開く。
git -C "$COORDINATOR" --no-pager --no-replace-objects show "$RESEARCH_RECORD_REF"
```

明示起動できる場合は、Claude Code ではメッセージ冒頭に `/dev:research-before-implementation`、Codex CLI では `$research-before-implementation` を指定する。どちらも固定版の本文まで照合する。必要な文書を開けない場合は着手しない。

根拠の妥当性や担当者の権限はこの補助コマンドでは判定しない。信頼できるローカル checkout と Git 設定を使い、照合中に同じ checkout や設定を並行変更しない。実行の隔離境界ではないため、コード側の基準コミットまたはインデックスにサブモジュールがあるか、`clean`・`process` の設定と追跡ファイルの `filter` 属性が共存する場合は `git status` の前に停止する。checkout の絶対パスや記録の本文を出力せず、エージェントの起動や外部取得もしない。読み取り専用のレビュー・調査や、この claim を使わない作業は従来どおり。

### ローカルで検証する

補助コマンドを変更したら、dotfiles の checkout ルートで Python 3.11 以上を使って次のテストを手動で実行する。

```sh
python3 -I tests/research_dispatch.py
python3 -I tests/skills.py
```
