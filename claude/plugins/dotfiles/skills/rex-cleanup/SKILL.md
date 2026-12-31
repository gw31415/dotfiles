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

## 所有者を確認する

Ama のセッションは消さない。空、終了済み、プロンプトだけ、管理用の名前でも所有者の証明にならない。片付けの依頼でも同じ。作成応答から保存した自分の ID がないものは報告だけにする。別の作業のペインが加わっていたら消さない。

OCI には定期削除を置かない。Mac の rex-reap は管理用ラベルを対象にする。Mac から OCI にファイルを送るだけなら SSH 経由の rsync を使う。転送用に rex new -- sleep を実行すると終了後も空のセッションが残る。

## 作業が終わったらすぐ消す（毎回）

Rex のセッションは、開いた会話がその中の作業の終わった直後に消す。会話の終わりや、あとの片付けまで待たない。終わったセッションは「shell exited」のまま残り、Ama の Rex に並び続けるため。セッションの数と名前（上の書式、1 作業 1 セッションが既定）は `reach` の「セッションの数と名前」。

- 終わりのある非対話コマンドは、ふだんは `session` を指定せず `rex_exec` を使う。対話用のページャーを起動しない既定値で実行し、その呼び出しが作ったセッションを終了後に閉じる。自分で開いたセッションを `session` で渡した場合は、呼び出しはタブだけを閉じるので、最後に自分でセッションを閉じる。
- `rex new --json` で自分が開いたセッションは、返った `.session_id` を保存する。最後の作業が正常終了でもエラー終了でも、出力を確認して必要な結果を保存し、他のタブも含めて実行中の作業がないと確かめたら、その次の呼び出しで閉じる。待ち時間切れや接続エラーだけでは終了したと見なさない。
- `rex_exec` が 45 秒を越えて返ったら、同じ要求を出し直さない。終わりは relay が見て閉じるので、結果は終わってから返答にある保存先を `rex_file_read` で読む。
- 会話を終える前に、自分が `rex new` したセッションを `kill` したかだけ確かめる。下の「調べる」で全体を見るのは Ama が「片付けて」と頼んだときと、動いているものが残っていそうなとき。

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

## 確認

対象ホストで作成時の ID が一覧から消えたことを確認する。作成者不明のもの、他の人のもの、実行中のものには触らない。
