---
name: rex-cleanup
description: Rex（mac・oci）に残った不要なセッションを調べて消すときに使う。「Rex のセッションを片付けて」「セッションが残ってる」と言われたとき、`rex_exec` が 45 秒を越えてセッションが残ったとき、Rex で作業した会話を終える前に使う。
---

# Rex の不要なセッションを消す

Rex のホストは `mac` と `oci` の 2 つ。入り方は `reach` スキル、Rex の操作は `rex` スキルにある。claude.ai からは `rex`・`rex_exec` の道具で、Claude Code からは `rex -S <host>` で同じことをする。

## 残る理由

- `rex_exec` は終われば自分のセッションを消すが、45 秒を越えると `mcp-xxxxxx` のセッションが残る（中身は終わっていても消えない）。
- `rex new` で作ったセッションは、`kill` するまで残る。
- Rex サーバーが再起動すると、残っていたセッションはシェルのプロンプトだけの状態で戻ってくる。

## その場で消す（毎回）

- `rex_exec` が時間切れになったら、`capture -s <label>` で読み終えたあとすぐ `kill <label>` する。
- 自分で `rex new` したセッションは、読み終えたら `kill` する。
- Rex を使った会話を終える前に、下の「調べる」を `mac` と `oci` の両方で 1 回流し、自分が残したものが無いか確かめる。

## 調べる

ホストごとに、全セッションのペインの状態と最後の数行を 1 回で集める（`rex_exec` 1 回、45 秒以内に終わる）。

```sh
for s in $(rex ls --json | jq -r '.sessions[].session_id'); do
  lbl=$(rex session inspect "$s" --json | jq -r .label)
  case "$lbl" in rex-cleanup-*) continue;; esac
  echo "=== $lbl $s"
  for b in $(rex block ls -s "$s" --json | jq -r '.. | objects | select(has("block_id")) | .block_id' | sort -u); do
    echo "-- $b"
    rex block call -s "$s" -b "$b" process | jq -c '{last_exit, fg: .foreground.name, cwd: .foreground.cwd}'
    rex capture -s "$s" -b "$b" --trim 2>/dev/null | tail -n 3
  done
done
```

- Code Mode のコネクタ（`portal_codemode_execute`）がある会話では、`mac` と `oci` の調べる・消すを execute 1 回にまとめる。無ければホストごとに `rex_exec` を 1 回ずつ呼ぶ。
- `rex_exec` には `label` を `rex-cleanup-survey` のように付ける（ループが自分を飛ばすため）。
- `block call` と `capture` には `-s` が要る。付けないと「block target not found」になる。

## 消してよいか決める

| 状態 | 扱い |
|---|---|
| `mcp-xxxxxx`（`rex_exec` の残り）で `last_exit` がある | 消す |
| どのペインも `last_exit` がある（終わったコマンドが `--keep-open` で残っている） | 消す |
| どのペインも `fg` がシェル（fish・zsh・bash）で、画面がプロンプトで終わっている | 不要とみなして消す。Ama が「片付けて」と頼んだときはそのまま消し、頼まれていないとき（会話の終わりの確認など）は自分が作ったものだけ消して、他は一覧で伝える |
| `fg` がシェル以外（nvim、claude、サーバー、ビルドなど）で動いている | 消さない。ラベルと動いているものを伝えて Ama に聞く |

迷ったら消さずに伝える。セッションの中身は消すと戻らない。

## 消す

決めたセッション ID を `rex kill <session_id>` する。数が多ければ 1 回の `rex_exec` でまとめる。

```sh
for s in <消す session_id ...>; do rex kill "$s" >/dev/null && echo "killed $s" || echo "FAILED $s"; done
rex ls
```

最後に `mac` と `oci` の両方で `rex ls` を見て、残すと決めたもの以外が無いことを確かめる。報告はホストごとに、消した数と残したもの（理由つき）を書く。
