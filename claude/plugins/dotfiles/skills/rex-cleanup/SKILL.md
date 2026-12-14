---
name: rex-cleanup
description: Rex（mac・oci）で `rex new` で開いたセッションを、作業が終わったらすぐ消すときに使う。「Rex のセッションを片付けて」「shell exited のまま残ってる」でも使う。
---

# Rex の不要なセッションを消す

Rex のホストは `mac` と `oci` の 2 つ。入り方は `reach` スキル、Rex の操作は `rex` スキルにある。claude.ai からは `rex`・`rex_exec` の道具で（呼び出しが何回もになるので Code Mode の execute にまとめる。呼び方は `reach`）、Claude Code からは `rex -S <host>` で同じことをする。

## 残る理由

- `rex_exec` は終われば自分のセッション（`session` を渡したときはタブ）を閉じる。45 秒を越えて返ったもの、呼び出しが途中で取り消されたもの（会話やポータルが待つのをやめた、`context canceled`）、終わった直後に Mac が寝て閉じ損ねたものも、relay が終わりを見張って閉じ、出力を返答にある保存先に残す。この見張りは relay の中にあるので、relay が再起動すると消える。
- Claude は `claude-<4 文字>-<作業名>`、レイ（ChatGPT）は `rei-<4 文字>-<作業名>`。4 文字は英小文字・数字（レイは数字を 1 文字以上含む）、作業名は英小文字・数字の語をハイフンでつなぐ。未指定のときだけ中立の `rex-exec-<16 桁の小文字16進数>`。接頭辞は認証ではない。
- `rex new` で作ったセッションは、`kill` するまで残る。
- Rex サーバーが再起動すると、残っていたセッションはシェルのプロンプトだけの状態で戻ってくる。

## 自動で消えるもの

Mac と OCI では rex-reap（dotfiles の `dotops rex-reap`、5 分ごと）が、上の命名規則に合うセッション（Claude は従来の `claude-` 全体）の取りこぼしを消す。時刻は初回観測から測り、次の実行で再確認する。取りこぼし用の画面記録はホストの `~/.local/state/rex-reap/captures/<セッション UUID>.log`（所有者のみ）に残る。relay 自身は OCI で `$XDG_STATE_HOME/tailnet-relay/results/`（既定は `~/.local/state/tailnet-relay/results/`）、Mac で `/tmp/rex_exec-<label>.log` に保存する。接頭辞は暫定の命名規約で、所有者を認証するものではない。他のラベルはペインを取得する前に除外する。

- どのペインもコマンドが終わったもの（「shell exited」）は 2 分で消える。relay の再起動で見張りが消えたものもここで消える。
- どのペインもプロンプトだけ（終わったペインが混じってもよい）で、画面もペインの組も 60 分変わらないものは消える。`rex new` で開いて使い終わったものもいずれ消えるが、60 分 Ama の Rex に並ぶので、下のとおり自分で消す。
- シェルのプロンプト以外（コマンド、nvim、claude、サーバー）が動いているペインが 1 つでもあるものと、管理対象外のもの（`user-session` など）には触らない。

なので、60 分より長くプロンプトのまま置いておきたいセッションは管理対象の名前にしない（Ama に残して見てもらうものなど）。

## 作業が終わったらすぐ消す（毎回）

Rex のセッションは、開いた会話がその中の作業の終わった直後に消す。会話の終わりや、あとの片付けまで待たない。終わったセッションは「shell exited」のまま残り、Ama の Rex に並び続けるため。セッションの数と名前（上の書式、1 作業 1 セッションが既定）は `reach` の「セッションの数と名前」。

- 終わりのある非対話コマンドは、ふだんは `session` を指定せず `rex_exec` を使う。対話用のページャーを起動しない既定値で実行し、その呼び出しが作ったセッションを終了後に閉じる。自分で開いたセッションを `session` で渡した場合は、呼び出しはタブだけを閉じるので、最後に自分でセッションを閉じる。
- `rex new --json` で自分が開いたセッションは、返った `.session_id` を保存する。最後の作業が正常終了でもエラー終了でも、出力を確認して必要な結果を保存し、他のタブも含めて実行中の作業がないと確かめたら、その次の呼び出しで閉じる。待ち時間切れや接続エラーだけでは終了したと見なさない。
- `rex_exec` が 45 秒を越えて返ったら、同じ要求を出し直さない。終わりは relay が見て閉じるので、結果は終わってから返答にある保存先を `rex_file_read` で読む。
- 会話を終える前に、自分が `rex new` したセッションを `kill` したかだけ確かめる。ほかの取りこぼしは rex-reap が消すので、下の「調べる」で全体を見るのは Ama が「片付けて」と頼んだときと、動いているものが残っていそうなとき。

自分が開いたものだけを、保存しておいたセッション ID で閉じ、一覧から消えたことを確かめる例（`host` と `session_id` は上で確認した値）:

```sh
rex -S "$host" --autostart=false kill "$session_id" &&
  listing=$(rex -S "$host" --autostart=false ls --json) &&
  printf '%s\n' "$listing" | jq -e --arg id "$session_id" '.sessions | all(.session_id != $id)'
```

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

- `rex_exec` には `label` を Claude は `claude-<4 文字>-rex-cleanup`、レイは `rei-<4 文字>-rex-cleanup` にする（ループが自分を飛ばすため）。
- `block call` と `capture` には `-s` が要る。付けないと「block target not found」になる。

## 消してよいか決める

| 状態 | 扱い |
|---|---|
| 自分の会話のもの（自分で取得した ID に一致） | 作業が終わっていれば消す |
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
