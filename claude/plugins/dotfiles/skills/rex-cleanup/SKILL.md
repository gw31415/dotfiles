---
name: rex-cleanup
description: Rex（mac・oci）のセッションを、作業が終わったらすぐ消すときに使う。`rex_exec` が still running を返したとき、`rex new` で開いたセッションの作業が終わったとき、「Rex のセッションを片付けて」「shell exited のまま残ってる」と言われたとき、Rex で作業した会話を終える前に使う。
---

# Rex の不要なセッションを消す

Rex のホストは `mac` と `oci` の 2 つ。入り方は `reach` スキル、Rex の操作は `rex` スキルにある。claude.ai からは `rex`・`rex_exec` の道具で（呼び出しが何回もになるので Code Mode の execute にまとめる。呼び方は `reach`）、Claude Code からは `rex -S <host>` で同じことをする。

## 残る理由

- `rex_exec` は `--keep-open` でセッションを作り、待ち時間（最大 45 秒）のうちに終われば自分で消す。越えると `[still running in session <label>…]` を返してセッションを残し、あとでコマンドが終わってもペインは消えない（Rex のアプリでは「shell exited」と出る）。名前は `label` を渡せばその名前、渡さなければ `mcp-xxxxxx`。終わった画面には `__relay_exit_` の行が出る。
- `rex new` で作ったセッションは、`kill` するまで残る。
- Rex サーバーが再起動すると、残っていたセッションはシェルのプロンプトだけの状態で戻ってくる。

## 作業が終わったらすぐ消す（毎回）

Rex のセッションは、開いた会話がその中の作業の終わった直後に消す。会話の終わりや、あとの片付けまで待たない。終わったセッションは「shell exited」のまま残り、Ama の Rex に並び続けるため。

- `rex_exec` が still running を返したら、同じ要求を出し直さず、その会話の中で終わりを待って読んで消す。capture して「まだ動いている」で手を離すと、終わったあと誰も消さずに残る。下を同じホストの `rex_exec` 1 回（`label` は `rex-cleanup-wait`、`timeout_seconds` 45）で流し、`[killed …]` が出るまで繰り返す。

```sh
L=<label>
b=$(rex block ls -s "$L" --json | jq -r '.. | objects | select(has("block_id")) | .block_id' | head -n 1)
rex wait -s "$L" "$b" --for 40s >/dev/null 2>&1
if rex block call -s "$L" -b "$b" process | jq -e '.last_exit != null' >/dev/null; then
  rex capture -s "$L" -b "$b" --trim | tail -n 60
  rex kill "$L" >/dev/null && echo "[killed $L]"
else
  echo "[still running in $L]"
fi
```

- 出力を 60 行より多く読みたいときは `tail` を変えるか、`kill` の前に `capture` をファイルに書いて `rex_file_read` で読む。
- 自分で `rex new` したセッションは、読み終えたその次の呼び出しで `kill` する。終わりを待つなら上と同じく `rex wait` で待ち、読んで消すまでを 1 回で流す。
- 会話を終える前の確認は取りこぼしの網で、消すのはそこまで延ばさない。Rex を使った会話を終える前に、下の「調べる」を `mac` と `oci` の両方で 1 回流し、自分が残したものが無いか確かめる。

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
    rex capture -s "$s" -b "$b" --trim 2>/dev/null | grep -q __relay_exit_ && echo "(rex_exec)"
    rex capture -s "$s" -b "$b" --trim 2>/dev/null | tail -n 3
  done
done
```

- `rex_exec` には `label` を `rex-cleanup-survey` のように付ける（ループが自分を飛ばすため）。
- `block call` と `capture` には `-s` が要る。付けないと「block target not found」になる。

## 消してよいか決める

| 状態 | 扱い |
|---|---|
| `rex_exec` の残り（`mcp-xxxxxx`、または `(rex_exec)` と出た）で、`last_exit` があるか `fg` がシェル | 消す（Claude が作ったもの。頼まれていなくても消す） |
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
