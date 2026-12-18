---
name: skill-review
description: gw31415 のスキルの使われ方と、使った後の却下・やり直しを調べ、使われていない・効いていない・古い・文脈を食うだけのスキルを消すか削るときに使う。週 1 回の見直しのルーティンと、「スキルを見直して」「使ってないスキルを消して」「スキルを整理して」と言われたときに使う。
---

# スキルを見直して消す・削る

## 変更前に管理区分を調べる

この区分は以下の全手順（削除・統合・移行・取り消しを含む）に優先する。既存スキルと Ama が作成を指定したものは要確認。変更・廃止は対象、理由、差分を示し、Ama がその内容を明示的に認めるまで待つ。自動改善で作成したものは自動管理とし、変更・廃止に個別の確認は要らない。利用が少ないだけで消さない。

dotfiles のルートで python3 oci/mcp-usage/manage.py list を実行し、Git に記録された区分を読む。未登録・不明は要確認。区分変更は Ama が対象と移動先を明示したときだけ python3 oci/mcp-usage/manage.py move 名前 auto または protected で行う。自動処理で移動しない。

共有スキルの自動改善は python3 oci/mcp-usage/manage.py apply HEADの完全なSHA create|update|retire 名前 を使う。作成と更新では SKILL.md 全文を標準入力に渡す。この経路では検査・コミット・push を一括で行うので、以下の手作業による保存と重複させない。自動処理が止まった場合は別経路で制限を回避しない。ユーザー指定の新規作成と承認済みの手動変更は通常の Git 手順で保存し、自動管理の印を付けない。

## 対象

- 目録のプラグインの自作スキル: `claude/plugins/*/skills/*`、`oci/plugins/*/skills/*`、`pi/plugins/*/skills/*`、`macos/plugins/*/skills/*`。
- Ama の repo のプロジェクトのスキル（`.claude/skills/*`）。探し方は `self-improve` の「共有に上げる」と同じ。
- 消さないもの: `self-improve`、`skill-review`、`publish-skill`、他のスキルが名前で呼んでいるもの（`grep -rn '<skill>' claude oci pi macos` で調べる。呼んでいる側も一緒に直せるなら別）、プラグインの最後の 1 つ（プラグインごと消すのは目録の書き換えなので Ama に提案する）、他のリポジトリのスキル（目録から外すのは Ama に提案する）。

## 1. 使われ方を集める（直近 60 日）

スキルごとに、使われた回数と、使った同じ会話の中で Ama に却下・やり直しされた回数を数える。

- claude.ai とクラウドのセッション（Claude Duet を含む）: `search_sessions` でスキル名（`<plugin>:<skill>` と `<skill>`）を引く。却下は、そのスキルを使った直後の Ama の「違う」「そうじゃない」「やり直して」「それはしないで」、👎、ツールの実行の拒否。
- Claude Code（OCI・Mac。入り方は `reach`）: `~/.claude/projects` の会話記録から数える。
  ```sh
  find ~/.claude/projects -name '*.jsonl' -mtime -60 -print0 | xargs -0 grep -ho '"skill":"[^"]*"' | sort | uniq -c | sort -rn
  ```
- `claude/lessons.md` と `git log --format='%ci %s' -- <スキルのフォルダ>`: 何度も直されているか、最後に手が入ったのはいつか。
- 重さ: `description` の文字数と、本文の文字数（`LC_ALL=C.UTF-8 wc -m`。ロケールが C だとバイト数になる）。

届かなかった記録（Mac が眠っている、検索の道具が無い）は「届かなかった」と書き、そこが主な使い場所かもしれないスキルを「使われていない」で消さない。

## 2. 判定

消す:

- 60 日、どの記録でも使われていない。年に数回の作業（年末の手続き、季節もの）のためのスキルは 1 年で見る。
- 古い: 指しているコマンド・ファイル・サービス・URL・アプリがもう無い（`ls`、`git log`、`command -v`、HTTP で確かめる）。一行の直しで生き返るなら消さずに `self-improve` で直す。
- 効いていない: 使うと却下・やり直しされることが続き、`self-improve` で 2 回直しても減らない。
- 重なっている: 別のスキルと同じ場面を受け持つ。中身を片方に寄せ、もう片方を消す（寄せる側の直しが先のコミット）。

削る（残すが短くする）:

- `description` が 250 文字を越える: いつ使うかと、Ama の言い回しだけにする。
- 本文に経緯、他のスキルと同じ説明、使われない節がある: 消す。本文が長いのに使う部分が一部なら、残りを参照ファイルに分ける。

迷ったら残す。次の見直しでもう一度見る。1 回の見直しで消すのは 5 つまで（多いと Ama が追えない）。

## 3. 直す

`self-improve` の手順 3〜5 と同じ線で行う。

- 1 スキル 1 コミット。メッセージは `skill-learn(<plugin>:<skill>): 削除 — <理由>` か `skill-learn(<plugin>:<skill>): 削る — <何を>`。`skill-learn` で始めるので、push のたびに CI の見張りがかかる。
- `claude/lessons.md` に `- YYYY-MM-DD <plugin>:<skill> — 削除（60 日使われていない）` のように 1 行。
- `sh claude/self-improve-guard.sh` と `sh claude/skills-check.sh`。確認・支払い・送信・サインインに関わる行を含むスキルは、消すのもガードが止める。そのときは消さず、Ama に「消してよいか」を差分とともに渡す。
- プロジェクトのスキルはその repo で、`sh <dotfiles>/claude/self-improve-guard.sh --project` を通し、その repo の運用（`git-workflow-by-stage`）でコミットする。非公開の repo の名前は dotfiles に書かない。

## 4. 知らせる

1 つのメッセージにまとめる: 消したもの・削ったものを 1 行ずつ（名前、理由、コミットの URL）、残したが怪しいもの（あれば 1 行）、届かなかった記録（あれば）。claude.ai に効くのは Ama が https://claude.ai/customize/plugins の dotfiles で「Check for updates」を押してからなので、その URL を添える。戻すのは「〇〇を戻して」で `git revert`（`self-improve` の「戻す」）。

何も消さなかった週は、見直しの結果を 1 行だけ返す。
