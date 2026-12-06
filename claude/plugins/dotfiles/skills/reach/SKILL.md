---
name: reach
description: スキルや依頼が、今いる場所とは別の環境（OCI サーバー・部屋の Raspberry Pi・Mac）での実行を前提にしているときに使う。どの環境からどの環境へどう入るかの対応表と、Rex で別の環境のコマンドを実行する手順。スキルの冒頭に「実行場所: oci」のように書いてあるとき、手元のシェルや CLI が前提なのに今の会話にそれが無いとき、「OCI で」「VPS で実行して」「Mac で実行して」と言われたときに使う。
---

# 別の環境で実行する

gw31415 のスキルは、動くのに必要な環境ごとに置いてある（claude.ai だけで済むもの・OCI が要るもの・Mac が要るもの・Pi が要るもの）。スキルの一覧はどの環境の Claude にも同じものが届くので、実行場所が今いる場所と違うことがある。そのときは下の表で実行場所へ入り、スキルの手順をそこで進める。

Mac・OCI・Pi は Tailscale でじかにつながっている。Mac と OCI は Rex で、Pi は許可されたコマンドだけの ssh で呼ぶ。

## 環境

| 名前 | 実体 | 入っているもの |
|---|---|---|
| claude.ai | Web・デスクトップ・モバイルのチャット、クラウドのセッション | ホストのシェルは無い。あるのは会話ごとに消えるサンドボックスとコネクタ。tailnet には入っていない |
| oci | OCI のサーバー（ubuntu、arm64、ホスト名 `oci-ama-private-work`） | CLI 一式（mise、gh、cf、rex など）、raspi-zerow への ssh |
| mac | Ama の Mac（`amacbook`） | GUI アプリ、Homebrew、rex |
| pi | 部屋の Raspberry Pi（`raspi-zerow`）。家電とプリンタ、Mac を起こす | 許可されたコマンドだけ。エージェントも Rex も動かない |

今どこにいるか分からなければ `hostname` と `uname -s` を見る。シェルが無く、mcp.amas.dev のコネクタの道具（`rex_exec`、`portal_codemode_execute` など）だけがあるなら claude.ai にいる。

## 入り方

| 今いる場所 ＼ 実行場所 | oci | mac | pi |
|---|---|---|---|
| claude.ai（mcp.amas.dev のコネクタあり） | `rex_exec` など（server `oci`） | `rex_exec` など（server `mac`） | `ssh_exec`（host `iwd-homectl`） |
| oci の Claude Code | そのまま | `rex -S mac …` | `ssh -F ~/.ssh/config iwd-homectl …` |
| mac の Claude Code | `rex -S oci …` | そのまま | `rex -S oci …` で oci に入ってから上と同じ |

- claude.ai からは mcp.amas.dev のコネクタの `rex_exec`・`ssh_exec` などを使う。1 回で済むならじかに、2 回以上なら Code Mode の execute にまとめる（下の「MCP ポータルの道具」）。
- mcp.amas.dev のコネクタが無い会話では、どの環境にも入れない。会話側のサンドボックスに CLI を入れて代用せず、コネクタを有効にしてもらう。クラウドのセッションに Mac のフォルダやリモートコントロールがつながっていれば、Mac にはそれも使える。
- oci の CLI は `host-cli-first-run` スキルに従い、あるかどうかを先に確かめずに直接実行する。
- pi で使えるコマンドは `home` スキルにある。
- クラウドのセッションの GitHub 接続に断られた操作（リポジトリの作成、公開設定の変更、`gh api` の 403 など）は、Ama に頼まず oci の `gh` で実行する（`git-workflow-by-stage` スキル）。

## MCP ポータルの道具（claude.ai から）

mcp.amas.dev のコネクタ（Cloudflare の MCP ポータル）の上流のうち、マシンに届くのは tailnet-relay（dotfiles の config/tailnet-relay）。OCI で動く tailnet のノードで、そこから Rex と SSH で各マシンに届く。ほかの上流（Knowledge Hub・QB History・Cloudflare API）も同じ Code Mode から呼べる。鍵もトークンも無く、相手は Tailscale の身元で確かめる。

| 道具 | 相手 | すること |
|---|---|---|
| `rex_exec` | Rex のホスト（server `mac`・`oci`） | `sh -c` で実行し、出力と終了コードを返す。45 秒まで。越えたらセッションが残るので `rex-cleanup` の「その場で消す」で待って読み、消す |
| `rex_file_read`・`rex_file_write` | 同上 | ファイルを読む・書く（rex cp）。画像は画像として返る |
| `rex` | 同上 | `rex -S <server> <args...>` をそのまま。`capture`・`send`・`list`・`kill`・`api call` など。使い方は `rex` スキルと `["--help"]` |
| `ssh_exec` | Tailscale の身元で入れる SSH（host `iwd-homectl` = raspi-zerow の家電） | 1 コマンド実行。raspi-zerow で使えるコマンドは `home` スキル |
| `peers` | tailnet | ノードの一覧と、`rex_label`（rex で入れる）・`tailscale_ssh`（ssh_exec で入れる） |
| `resolve`・`ping`・`http_request`・`tcp_check` | tailnet | 名前解決・疎通・HTTP・ポート |

- 呼び出しが 1 回で済むとき（エアコンをつけるだけ、ファイルを 1 つ読むだけ、など）は、上の表の道具をじかに呼ぶ。1 回のために Code Mode を使わない。
- 呼び出しが 2 回以上になるとき（いくつかを並べて呼ぶ、結果を見て次を呼ぶ、同じ道具を繰り返す）は、直接の道具を続けて呼ばず、Code Mode の execute 1 回にまとめる。互いに依存しなければ `Promise.all` で並行に、依存するなら順に（「電気を全部消して Mac もスリープ」なら照明 2 つと Mac を 1 回で）。1 回のつもりが途中で 2 回目が要ると分かったら、そこから先を execute にまとめる。同時に走るのは 4 本まで。
- Code Mode の道具は `portal_codemode_search` と `portal_codemode_execute`。遅延読み込みの一覧にしか無いことが多いので、ToolSearch で `portal_codemode` を探して読み込む。「Amas MCP Codemode」のコネクタはこの 2 つだけを、「Amas mcp」は表の道具をそのまま出す（ポータルの `code_mode` によって変わる。`mcp-portal` スキル）。
- 片方の形しか見えないときは、見える方で呼ぶ。直接の道具が無ければ 1 回でも execute で、Code Mode の道具が無ければ直接の道具を順に呼ぶ。
- execute の中での名前は、ハイフンが `_` になる（`tailnet-relay_rex_exec` → `codemode.tailnet_relay_rex_exec({server: "oci", command: "…"})`、`ssh_exec` → `codemode.tailnet_relay_ssh_exec({host: "iwd-homectl", command: "…"})`）。名前と引数に迷ったら search の `codemode.tools()` で確かめる。
- execute の中の戻り値は MCP の content の配列（`[{type: "text", text: "…"}]`）。`r[0].text` を取り出し、JSON なら `JSON.parse` してから使う。`rex_exec` は出力の最後に `[exit <コード>]` が付く。
- 上流がエラーを返すと、その呼び出しは reject される。続けたい処理は `try/catch` か `Promise.allSettled` で受ける。`rex_exec` の 45 秒の上限は execute の中でも同じ。
- 道具が見当たらなければ `portal_list_servers` を見る。無効なら `portal_toggle_servers` が返す URL を Ama に開いてもらう。道具の一覧は会話の開始時のものなので、選び直したあとは新しい会話が要る。
- server `mac` が時間切れや接続失敗になったら Mac はスリープしている。`ssh_exec` で iwd-homectl に `wake-mac` を送り、5 秒待ってやり直す。Rex が答えても画面だけ眠っていることがあるので、画面操作の道具が止まったときも同じ（下の「Mac が応答しないとき」）。
- relay は OCI だけで動く。OCI が落ちている間はどのマシンにも届かないので、Ama に伝える。
- 自分で作った Rex のセッションと一時ファイルは消す。Ama のセッションには触らない。残ったセッションの調べ方と消し方は `rex-cleanup` スキル。

## Rex で実行する（mac・oci）

`rex -S <ラベル>` で相手の Rex サーバーにつなぐ。ラベルは `mac` と `oci`。認証は Tailscale の本人確認だけで、鍵やパスワードは要らない。Rex の細かい使い方は `rex` スキルにある。

結果を読みたいコマンドは、専用のセッションを作り、読み、消す。

```sh
c=$(rex -S mac new <作業の名前> --json --keep-open -- sh -c '<コマンド>')
s=$(printf '%s' "$c" | jq -r .session_id)
b=$(printf '%s' "$c" | jq -r '.initial_windows[0].block_ids[0]')
rex -S mac capture -b "$b" --trim     # 出力を読む。終わっていなければ少し待って読み直す
rex -S mac kill "$s"                  # 読み終えたらすぐ消す（会話の終わりまで待たない）
```

- `--keep-open` を付ける。付けないと、コマンドが終わった時点で端末が消えて読めなくなる。
- 終了コードだけ要るなら、既にあるセッションで `rex -S mac run -s "$s" --wait --focus=false -- <コマンド>`。rex の終了コードがそのコマンドの終了コードになる。
- コマンドはログインシェルの環境で動く（mac なら Homebrew・mise に PATH が通り、キーチェーンの認証も使える）。
- 出力は端末の画面を読み取ったもの。標準出力と標準エラーは分かれず、長い行は折り返される。大きな出力・正確さが要る出力・バイナリは、相手側でファイルに書いて `rex cp mac:<ファイル> .` で持ってくる。送るときは `rex cp <ファイル> mac:<フォルダ>/`。
- 自分で作ったセッションだけを消す。Ama が使っているセッション（`rex -S mac ls` に元からあるもの）には触らない。
- `rex forward ssh-agent`（手元の ssh 鍵を相手に貸す）は使わない。
- ラベルが見つからないと言われたら `rex hosts` で確かめる。無ければ `rex hosts add <ラベル> https://<相手の Rex のノード名>.<tailnet の名前>` で足す。ノード名は `tailscale status` に出る（mac は `amacbook-rex`、oci は `oci-ama-private-work`）。tailnet の名前は `tailscale status --json | jq -r .MagicDNSSuffix`。短い名前だけでは証明書が合わず失敗する。

## Mac が応答しないとき

`rex -S mac …` が時間切れや接続失敗になったら、Mac はスリープしている。Pi から起こしてやり直す。

```sh
ssh -F ~/.ssh/config iwd-homectl wake-mac   # oci で実行。成功すると "wake-mac: sent"
sleep 5
rex -S mac whoami
```

2 回試しても届かなければ、Mac の電源かネットワークが切れている。Ama に伝えて止める。画面操作（computer use）をする前に起こすときも同じ。

Rex が普通に答えていても、画面だけがスリープしていることがある。Mac に届く道具（computer use、デスクトップアプリ内のブラウザ、Mac のシェルやファイルの道具）が次のどれかを返したら、それが起こす合図。Ama に伝える前・待つ前に、まず `wake-mac` を送り、5 秒待って 1 回だけやり直す。

- 画面がロックされている（screen is locked）、画面が眠っている（display asleep）
- ウィンドウの画像が届かない（delivered no picture of this window）、ウィンドウを今のデスクトップへ移せない
- 端末につながらない、スリープ・オフラインかもしれない

道具の文面が「ユーザーが戻ってから試す」「待つ」と言っていても、起こす前にそれに従って止めない。起こしてもなお同じなら、パスワードでの解除が要るなどの本当に手の出せない状態なので、そこで Ama に伝える。

## Pi で実行する

```sh
ssh -F ~/.ssh/config iwd-homectl <コマンド> [引数...]
ssh -F ~/.ssh/config iwd-homectl help
```

- oci で実行する。行き先は raspi-zerow の中の AI 専用ノード `iwd-homectl`（鍵なし、Tailscale の身元で通る）で、許可されたコマンドを 1 回に 1 つだけ動かせる。シェルは無い。
- raspi-zerow 本体への ssh（ama、Tailscale SSH の check）は Pi を管理するとき（`mise run pi:apply`）のためのもので、家電の操作や wake-mac には使わない。

## スキルを書く側の決まり

- 実行場所が claude.ai 以外のスキルは、本文の最初に「実行場所: oci」のように 1 行で書く。
- 新しく作るときは、できるだけ上の環境だけで動く形にする（claude.ai だけで完結 > oci > mac・pi）。
- 入り方はこのスキルにだけ書き、各スキルには書かない。
- 置き場所と配り方は `publish-skill` スキルにある。
