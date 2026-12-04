---
name: reach
description: スキルや依頼が、今いる場所とは別の環境（OCI サーバー・部屋の Raspberry Pi・Mac）での実行を前提にしているときに使う。どの環境からどの環境へどう入るかの対応表。スキルの冒頭に「実行場所: oci」のように書いてあるとき、手元のシェルや CLI が前提なのに今の会話にそれが無いとき、「OCI で」「VPS で実行して」と言われたときに使う。
---

# 別の環境で実行する

gw31415 のスキルは、動くのに必要な環境ごとに置いてある（claude.ai だけで済むもの・OCI が要るもの・Mac が要るもの・Pi が要るもの）。スキルの一覧はどの環境の Claude にも同じものが届くので、実行場所が今いる場所と違うことがある。そのときは下の表で実行場所へ入り、スキルの手順をそこで進める。

## 環境

| 名前 | 実体 | 入っているもの |
|---|---|---|
| claude.ai | Web・デスクトップ・モバイルのチャット、クラウドのセッション | ホストのシェルは無い。あるのは会話ごとに消えるサンドボックスとコネクタ |
| oci | OCI のサーバー（ubuntu、arm64、ホスト名 `oci-ama-private-work`）。dev-session-mcp の先にあるホスト | CLI 一式（mise、gh、cf、rex など）、wakepi への ssh |
| mac | Ama の Mac（`amacbook`） | GUI アプリ、Homebrew |
| pi | 部屋の Raspberry Pi（`wakepi`）。家電とプリンタ、Mac を起こす | 許可されたコマンドだけ。エージェントは動かない |

今どこにいるか分からなければ `hostname` と `uname -s` を見る。シェルが無く、dev-session-mcp のツール（`open_session` など）だけがあるなら claude.ai にいる。

## 入り方

| 今いる場所 ＼ 実行場所 | oci | pi | mac |
|---|---|---|---|
| claude.ai | dev-session-mcp（`profile="host"`） | dev-session-mcp の `admin:host-network` で `ssh -F ~/.ssh/config wakepi …` | 下の「Mac で実行する」 |
| oci の Claude Code | そのまま | `ssh -F ~/.ssh/config wakepi …` | 下の「Mac で実行する」 |
| mac の Claude Code | dev-session-mcp のコネクタ | oci に入ってから上と同じ | そのまま |

- dev-session-mcp の使い方（コマンドの実行、ファイルの読み書き、添付ファイルの受け渡し）は `dev-session-cli` スキルに従う。
- oci の CLI は `host-cli-first-run` スキルに従い、あるかどうかを先に確かめずに直接実行する。
- pi で使えるコマンドは `home` スキルにある。
- dev-session-mcp のコネクタが無い会話では oci にも pi にも入れない。会話側のサンドボックスに CLI を入れて代用せず、コネクタを有効にしてもらう。

## Mac で実行する

oci や claude.ai から Mac のシェルへ入る経路は作っていない（2026-12 時点）。

- Mac の画面操作でよければ、Mac を起こして（`home` スキルの wake-mac）computer use を使う。
- クラウドのセッションに Mac のフォルダやリモートコントロールがつながっていれば、それを使う。
- どちらも無ければ、Mac でしかできないことを伝えて止める。oci から Mac へ ssh する設定を勝手に足さない。

## スキルを書く側の決まり

- 実行場所が claude.ai 以外のスキルは、本文の最初に「実行場所: oci」のように 1 行で書く。
- 新しく作るときは、できるだけ上の環境だけで動く形にする（claude.ai だけで完結 > oci > mac・pi）。
- 置き場所と配り方は `publish-skill` スキルにある。
