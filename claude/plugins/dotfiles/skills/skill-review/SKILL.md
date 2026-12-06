---
name: skill-review
description: gw31415 のスキルの使われ方と、使った後の却下・やり直しを調べ、使われていない・効いていない・古い・文脈を食うだけのスキルを消すか削るときに使う。週 1 回の見直しのルーティンと、「スキルを見直して」「使ってないスキルを消して」「スキルを整理して」と言われたときに使う。
---

# スキルを見直して消す・削る

スキルの `description` は毎回の会話に読み込まれ、本文は使うたびに読み込まれる。使われないもの・効かないもの・古いものは、置いておくだけで文脈と判断を食う。見つけたら直すより先に消すことを考え、残すものは短くする。直しや追加は `self-improve` の仕事で、これはその逆向き。1 スキル 1 コミットで main に入れ、Ama にはいちいち許可を取らない（`git revert` で戻せるため）。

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
