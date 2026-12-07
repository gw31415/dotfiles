---
name: rex-cleanup
description: Rex（mac・oci）のセッションを、作業が終わったらすぐ消すときに使う。`rex new` で開いたセッションの作業が終わったとき、「Rex のセッションを片付けて」「shell exited のまま残ってる」と言われたとき、Rex で作業した会話を終える前に使う。
---

# Rex の不要なセッションを消す

Rex のホストは `mac` と `oci` の 2 つ。入り方は `reach` スキル、Rex の操作は `rex` スキルにある。claude.ai からは `rex`・`rex_exec` の道具で（呼び出しが何回もになるので Code Mode の execute にまとめる。呼び方は `reach`）、Claude Code からは `rex -S <host>` で同じことをする。

## 残る理由

- `rex_exec` は終われば自分のセッション（`session` を渡したときはタブ）を閉じる。45 秒を越えて返ったものと、呼び出しが途中で取り消されたもの（会話やポータルが待つのをやめた、`context canceled`）も、relay が終わりを見張って閉じ、出力を `/tmp/rex_exec-<label>.log` に残す。それでも、動いている間に relay が再起動した・12 時間を越えた・Rex サーバーが再起動したものは残る（Rex のアプリでは「shell exited」やプロンプトだけ）。
- `rex_exec` に `label` を渡さないと `claude-<6 桁>` という名前になり、どの会話の何の作業か分からず、別の会話が消してよいか決められない。毎回 `claude-<4 文字>-<作業名>` を渡す。
- `rex new` で作ったセッションは、`kill` するまで残る。
- Rex サーバーが再起動すると、残っていたセッションはシェルのプロンプトだけの状態で戻ってくる。

## 作業が終わったらすぐ消す（毎回）

Rex のセッションは、開いた会話がその中の作業の終わった直後に消す。会話の終わりや、あとの片付けまで待たない。終わったセッションは「shell exited」のまま残り、Ama の Rex に並び続けるため。セッションの数と名前（`claude-<4 文字>-<作業名>`、1 作業 1 セッションが既定）は `reach` の「セッションの数と名前」。

- 自分で `rex new` した作業のセッションは、作業が終わったその次の呼び出しで `kill` する。中のタブもまとめて消える。
- `rex_exec` が 45 秒を越えて返ったら、同じ要求を出し直さない。終わりは relay が見て閉じるので、結果は終わってから `/tmp/rex_exec-<label>.log` を `rex_file_read` で読む。
- 会話を終える前の確認は取りこぼしの網で、消すのはそこまで延ばさない。Rex を使った会話を終える前に、下の「調べる」を `mac` と `oci` の両方で 1 回流し、自分が残したものが無いか確かめる。

## 調べる

ホストごとに、全セッションのペインの状態と最後の数行を 1 回で集める（`rex_exec` 1 回、45 秒以内に終わる）。

```sh
for s in $(rex ls --json | jq -r '.sessions[].session_id'); do
  lbl=$(rex session inspect "$s" --json | jq -r .label)
  case "$lbl" in *-rex-cleanup|rex-cleanup-*) continue;; esac
  echo "=== $lbl $s"
  for b in $(rex block ls -s "$s" --json | jq -r '.. | objects | select(has("block_id")) | .block_id' | sort -u); do
    echo "-- $b"
    rex block call -s "$s" -b "$b" process | jq -c '{last_exit, fg: .foreground.name, cwd: .foreground.cwd}'
    rex capture -s "$s" -b "$b" --trim 2>/dev/null | tail -n 3
  done
done
```

- `rex_exec` には `label` を `claude-<4 文字>-rex-cleanup` にする（ループが自分を飛ばすため）。
- `block call` と `capture` には `-s` が要る。付けないと「block target not found」になる。

## 消してよいか決める

| 状態 | 扱い |
|---|---|
| 自分の会話のもの（`claude-<自分の 4 文字>-`） | 作業が終わっていれば消す |
| 別の会話の Claude のもの（`claude-` で始まる）か前の名前の `mcp-` で、どのペインも `last_exit` がある | 消す（頼まれていなくても消す） |
| 別の会話の Claude のもので、プロンプトだけか、シェル以外が動いている | その会話が作業中かもしれないので、Ama が「片付けて」と頼んだときのプロンプトだけのもの以外は残し、ラベルを伝える。`mcp-` のプロンプトだけのものは消す |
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
