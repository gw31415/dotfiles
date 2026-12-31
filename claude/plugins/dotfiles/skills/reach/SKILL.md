---
name: reach
description: "Codex Desktop・Mac画面操作前、ロック・描画不可の報告前に必ず確認。OCI サーバー・部屋の Raspberry Pi・Mac で実行するとき、どこからどう入るかと Rex での実行手順。スキルに「実行場所: oci」とあるとき、前提のシェルや CLI が今の会話に無いとき、「OCI で」「Mac で実行して」と言われたとき、Mac や Pi に届かないとき、mac-chrome が画面ロックや hidden で描画しないときに使う。"
---

# 別の環境で実行する

**Mac画面の入口（Codex Desktopを含む）** 画面操作可否が未確認なら、GUI操作前にOCIで `~/.config/mise/files/mac-rex --display`。Rex応答だけで判定しない。ロックや描画不可は下記の起床手順で1回だけ再確認してから報告。Desktop指定時はCodex CLI実行で代替しない。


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
| oci の Claude Code | そのまま | `~/.config/mise/files/mac-rex …` | `ssh -F ~/.ssh/config iwd-homectl …` |
| mac の Claude Code | `rex -S oci …` | そのまま | `rex -S oci …` で oci に入ってから上と同じ |

- claude.ai からは mcp.amas.dev のコネクタの `rex_exec`・`ssh_exec` などを使う。1 回で済むならじかに、2 回以上なら Code Mode の execute にまとめる（下の「MCP ポータルの道具」）。
- mcp.amas.dev のコネクタが無い会話では、どの環境にも入れない。会話側のサンドボックスに CLI を入れて代用せず、コネクタを有効にしてもらう。クラウドのセッションに Mac のフォルダやリモートコントロールがつながっていれば、Mac にはそれも使える。
- oci の CLI は `host-cli-first-run` スキルに従い、あるかどうかを先に確かめずに直接実行する。
- pi で使えるコマンドは `home` スキルにある。
- クラウドのセッションの GitHub 接続に断られた操作（リポジトリの作成、公開設定の変更、`gh api` の 403 など）は、Ama に頼まず oci の `gh` で実行する（`git-workflow-by-stage` スキル）。

## 「届かない」と言う前に

- Mac・Pi・OCI に「届かない」「ここからは操作できない」と言う前に、上の表の道を全部試す。Mac は `wake-mac` を送ってからやり直す（下の「Mac が応答しないとき」）。Pi は `ssh_exec` が無ければ oci 経由で。Ama に手元でコマンドを打ってもらうのは、全部の道が駄目だったときだけ。
- クラウドのセッションのネットワークに止められた外のダウンロードや接続（プロキシの 403 など）は、Ama に渡す前に oci で実行する（`rex_exec` で curl・rclone など）。
- Ama が言うパス（`~/work` など）がどのマシンのものか分からなければ、先に oci で探す（dev session は oci）。
- Tailscale の管理画面での作業を Ama に頼む前に、今ある道（oci → Pi など）で届くか試す。

## MCP ポータルの道具（claude.ai から）

mcp.amas.dev のコネクタ（Cloudflare の MCP ポータル）の上流のうち、マシンに届くのは tailnet-relay（dotfiles の config/tailnet-relay）。OCI で動く tailnet のノードで、そこから Rex と SSH で各マシンに届く。ほかの上流（Knowledge Hub・QB History・Cloudflare API）も同じ Code Mode から呼べる。鍵もトークンも無く、相手は Tailscale の身元で確かめる。

| 道具 | 相手 | すること |
|---|---|---|
| `rex_exec` | Rex のホスト（server `mac`・`oci`） | `sh -c` で実行し、出力と終了コードを返す。新しいセッションか、`session` を渡せばそのセッションの新しいタブで動き、終わればそのセッション・タブは閉じる。45 秒まで待ち、越えても終われば閉じて出力を返答にある保存先に残す（下の「セッションの数と名前」） |
| `rex_file_read`・`rex_file_write` | 同上 | ファイルを読む・書く（rex cp）。画像は画像として返る |
| `rex` | 同上 | `rex -S <server> <args...>` をそのまま。`capture`・`send`・`list`・`kill`・`api call` など。使い方は `rex` スキルと `["--help"]` |
| `ssh_exec` | Tailscale の身元で入れる SSH（host `iwd-homectl` = raspi-zerow の家電） | 1 コマンド実行。raspi-zerow で使えるコマンドは `home` スキル |
| `peers` | tailnet | ノードの一覧と、`rex_label`（rex で入れる）・`tailscale_ssh`（ssh_exec で入れる） |
| `resolve`・`ping`・`http_request`・`tcp_check` | tailnet | 名前解決・疎通・HTTP・ポート |

- 呼び出しが 1 回で済むとき（エアコンをつけるだけ、ファイルを 1 つ読むだけ、など）は、上の表の道具をじかに呼ぶ。1 回のために Code Mode を使わない。
- 呼び出しが 2 回以上になるとき（いくつかを並べて呼ぶ、結果を見て次を呼ぶ、同じ道具を繰り返す）は、直接の道具を続けて呼ばず、Code Mode の execute 1 回にまとめる。1 つの返事の中で直接の道具を 2 つ以上同時に呼ぶ（並行の呼び出し）のも 2 回に数える。ログを読む・ファイルを 2 つ読むなど同時に出したくなったら、直接の道具を並べず execute の中の `Promise.all` にする。互いに依存しなければ `Promise.all` で並行に、依存するなら順に（「電気を全部消して Mac もスリープ」なら照明 2 つと Mac を 1 回で）。1 回のつもりが途中で 2 回目が要ると分かったら、そこから先を execute にまとめる。同時に走るのは 4 本まで。
- Code Mode の道具は `portal_codemode_search` と `portal_codemode_execute`。遅延読み込みの一覧にしか無いことが多いので、ToolSearch で `portal_codemode` を探して読み込む。「Amas MCP Codemode」のコネクタはこの 2 つだけを、「Amas mcp」は表の道具をそのまま出す（ポータルの `code_mode` によって変わる。`mcp-portal` スキル）。
- 直接の道具（`mcp__Amas_mcp__…`）も遅延読み込みの一覧にあることが多い。呼び出しが 1 回なら、ToolSearch で `select:mcp__Amas_mcp__<名前>` をその 1 つだけ読み込んで呼び、Code Mode を読み込まない。
- 片方の形しか見えないときは、見える方で呼ぶ。「見えない」は、遅延読み込みの一覧も ToolSearch も探して無いときだけ。直接の道具が無ければ 1 回でも execute で、Code Mode の道具が無ければ直接の道具を順に呼ぶ。
- execute の中での名前は、ハイフンが `_` になる（`tailnet-relay_rex_exec` → `codemode.tailnet_relay_rex_exec({server: "oci", command: "…"})`、`ssh_exec` → `codemode.tailnet_relay_ssh_exec({host: "iwd-homectl", command: "…"})`）。名前と引数に迷ったら search の `codemode.tools()` で確かめる。
- execute の中の戻り値は MCP の content の配列（`[{type: "text", text: "…"}]`）。`r[0].text` を取り出し、JSON なら `JSON.parse` してから使う。`rex_exec` は出力の最後に `[exit <コード>]` が付く。
- 上流がエラーを返すと、その呼び出しは reject される。続けたい処理は `try/catch` か `Promise.allSettled` で受ける。`rex_exec` の 45 秒の上限は execute の中でも同じ。
- 道具が見当たらなければ `portal_list_servers` を見る。無効なら `portal_toggle_servers` が返す URL を Ama に開いてもらう。道具の一覧は会話の開始時のものなので、選び直したあとは新しい会話が要る。
- server `mac` が時間切れや接続失敗になったら、下の「Mac が応答しないとき」。
- relay は OCI だけで動く。OCI が落ちている間はどのマシンにも届かないので、Ama に伝える。
- 自分で作った Rex のセッションと一時ファイルは消す。Ama のセッションには触らない。残ったセッションの調べ方と消し方は `rex-cleanup` スキル。

## OCI の opencode を呼ぶ（Fable など）

Ama が「opencode の Fable で」と道具を名指ししたら、OCI の opencode を非対話で呼ぶ。Claude Code のサブエージェントなど別の道具で代えない。opencode は OCI にだけある。

```sh
cd <作業の repo> && opencode run -m anthropic/claude-fable-5-2 '<依頼>'
```

- claude.ai からは `rex_exec`（server `oci`）で。45 秒を越えるもの（レビューなど）は、作業のセッションを開いて `rex_exec` に `session` を渡すか、出力をファイルに書かせて後から `rex_file_read` で読む。
- 既定のモデルは `~/.config/opencode/opencode.json` のもの。Fable は `-m` で選ぶ。返事の頭に `> build · claude-fable-5-2` と出るのが確かめ。
- 外に出られずに止まったら、先に `env | grep -i proxy` を見る。`socks5://tsnet:…` が入っていれば、OCI の Rex サーバーが relay の子として起きている（opencode は Bun で、SOCKS5 を扱えない）。relay は `--autostart=false` で rex を呼ぶので普通は起きない（config/tailnet-relay/README.md）。起きていたら直し方を探し、プロキシを外す・別の道具で代えるで済ませない。

## Rex で実行する（mac・oci）

`rex -S <ラベル>` で相手の Rex サーバーにつなぐ。ラベルは `mac` と `oci`。認証は Tailscale の本人確認だけで、鍵やパスワードは要らない。Rex の細かい使い方は `rex` スキルにある。

### 人が途中から見ても分かる端末にする

- `rex_exec` の `title` に「何をどうしているか」を短く書く（例: `登録画面のテスト`）。ラベルは ID と作業を見分けるための短い名前のまま。端末に出すので、パス、引数、秘密、個人情報は書かない。
- 入出力がない処理でも端末には開始と終了を出す。複数の工程は区切りで短い進捗を出し、見えている事実と待ち先を書く。長いログは必要な分だけ見えるようにし、機械向けの JSON やパイプに案内を混ぜない。秘密を含み得るコマンドをそのまま表示したり `set -x` で流したりしない。
- 生の `rex` や既存の対話シェルでは relay が案内を足せない。タブ名を工程名にし、必要なら `printf '%s\n' '登録画面のテストを開始' > /dev/tty` のように端末へ案内する。TTY がなければ機械出力を優先する。終了表示を見せるために不要な待機やセッションの延命はしない。

### セッションの数と名前

Ama の Rex に並ぶので、セッションを作りすぎない。

- 1 つの作業には 1 つのセッションを既定にする。コマンドごと・手順ごとに新しいセッションを開かず、そのセッションのタブ（`rex window new -s`）やペイン（`rex split`）に分ける。別のセッションにするのは理由があるとき（別のホスト、Ama に残して見てもらうもの、並べて長く動かすものを分けたいなど）だけで、1 つに縛るものではない。
- 作成者で分ける。レイ（ChatGPT）は `rei-<4 文字>-<作業名>`、Claude は `claude-<4 文字>-<作業名>`（例 `claude-k3p9-pi-apply`）。`claude-` は Claude が作った印、4 文字（英小文字と数字、レイは数字を 1 文字以上含む）は会話の印で、会話で最初に Rex を使うときに決めて、その会話の間は同じものを使う（別の会話のものと見分けるため）。作業名は英小文字・数字の語をハイフンでつないで何の作業か分かるもの。タブの名前は作業名の中の手順（`build`、`tests` など）。
- claude.ai から:
  - コマンド 1 つで済む作業は、`rex_exec` に `label` をこの名前で渡すだけ。終われば閉じる。
  - コマンドが 2 つ以上になる作業は、先に `rex new claude-<4 文字>-<作業名>`（コマンド無し）でセッションを開き、以降の `rex_exec` には `session` にその名前、`label` にタブの名前を渡す。各コマンドはそのセッションのタブで動き、終わればタブが閉じる。作業が終わったらすぐ `kill` でセッションを消す（`rex-cleanup`）。
  - `rex_exec` が 45 秒を越えて返ったら、動いている間は返事にある `capture` で読む。終わればタブ・セッションは閉じ、出力は返答にある保存先に残るので `rex_file_read` で読む。待つなら `rex wait -s <セッション> <block> --for 40s` を `rex_exec` で流してから読む。

### Claude Code から

作業のセッションを 1 つ開き、コマンドはそのタブで動かして読み、作業が終わったらすぐ消す。

```sh
mac_rex="$HOME/.config/mise/files/mac-rex"
s=$("$mac_rex" new claude-<4 文字>-<作業名> --json | jq -r .session_id)
c=$("$mac_rex" window new -s "$s" <手順> --json --keep-open --focus=false -- sh -c '<コマンド>')
b=$(printf '%s' "$c" | jq -r '.block_ids[0]')
"$mac_rex" wait -s "$s" "$b"                 # 終わるまで待つ（終了コードが返る）
"$mac_rex" capture -s "$s" -b "$b" --trim    # 出力を読む
"$mac_rex" window close -s "$s" "$(printf '%s' "$c" | jq -r .window_id)"   # 読んだタブは閉じる
"$mac_rex" kill "$s"                         # 作業が終わったらすぐ消す（会話の終わりまで待たない）
```

- `--keep-open` を付ける。付けないと、コマンドが終わった時点で端末が消えて読めなくなる。読み終えたタブは閉じる。
- 終了コードだけ要るなら、作業のセッションで `~/.config/mise/files/mac-rex run -s "$s" --wait --focus=false -- <コマンド>`。rex の終了コードがそのコマンドの終了コードになる。
- コマンドはログインシェルの環境で動く（mac なら Homebrew・mise に PATH が通り、キーチェーンの認証も使える）。
- 出力は端末の画面を読み取ったもの。標準出力と標準エラーは分かれず、長い行は折り返される。大きな出力・正確さが要る出力・バイナリは、相手側でファイルに書いて `rex cp mac:<ファイル> .` で持ってくる。送るときは `rex cp <ファイル> mac:<フォルダ>/`。
- Mac から OCI への転送は SSH 経由の rsync を使う。転送用に rex new -- sleep を使わない。
- 自分で作ったセッションだけを消す。Ama が使っているセッションには触らない。
- `rex forward ssh-agent`（手元の ssh 鍵を相手に貸す）は使わない。
- ラベルが見つからないと言われたら `rex hosts` で確かめる。無ければ `rex hosts add <ラベル> https://<相手の Rex のノード名>.<tailnet の名前>` で足す。ノード名は `tailscale status` に出る（mac は `amacbook-rex`、oci は `oci-ama-private-work`）。tailnet の名前は `tailscale status --json | jq -r .MagicDNSSuffix`。短い名前だけでは証明書が合わず失敗する。

## Mac の起床を入口で済ませる

- Amas MCP の Rex 操作では relay が疎通を確認し、応答しなければ wakepi を送り再確認する。OCI から Mac の CLI を使う場合も、直接の `rex -S mac …` ではなく `~/.config/mise/files/mac-rex …` を使う。未応答なら 1 回だけ送信し、送信失敗・再疎通失敗時は本体コマンドを実行しない。
- Mac の画面が操作できるとまだ確かめられないときは、画面操作ツールの前に OCI で `~/.config/mise/files/mac-rex --display` を実行する。wakepi の送信と Rex の疎通は確認するが、画面ロックや描画は画面操作の入口で別に確かめる。
- 直接の computer use・mac-chrome・生の Rex CLI は別の入口で、wakepi を内蔵しない。この仕組みでそれらの直接呼び出しを強制的に止めるわけではない。

Rex が普通に答えていても、画面だけがスリープしていることがある。Mac に届く道具（computer use、mac-chrome＝Mac の普段の Chrome の `mac_chrome_browser_*`、デスクトップアプリ内のブラウザ、Mac のシェルやファイルの道具）が次のどれかを返したら、それが起こす合図。Ama に伝える前・待つ前に、まず `mac-rex --display` で 1 回だけ起床を試し、疎通後に 1 回だけやり直す。

- 画面がロックされている（screen is locked、`CGSSessionScreenIsLocked` が true）、画面が眠っている（display asleep）
- タブの `document.visibilityState` が `hidden` で、モーダルやページが描画されない
- ウィンドウの画像が届かない（delivered no picture of this window）、ウィンドウを今のデスクトップへ移せない
- 端末につながらない、スリープ・オフラインかもしれない

ロックに見えても、Pi の疎通が OK の間は Mac の常駐アプリが画面ロックを外している（`home` スキル）ので、`wake-mac` で起こせばそのまま使える。起こした画面は暗いが、ついている扱いでスクリーンショットも撮れる。起こしてもなおロック画面が残るなら、Pi の疎通が切れてロックが戻っているので、そこで Ama に解除を頼む。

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
