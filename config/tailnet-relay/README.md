# tailnet-relay

claude.ai のように tailnet に入っていないクライアントから、tailnet の中の機器に届くための MCP サーバー (Go の 1 バイナリ、状態は tsnet のノードの鍵だけ)。

- 自分自身が tsnet で tailnet のノード `tailnet-relay` になる。HTTP・SSH・TCP・ping・DNS は全部このノードから出るので、届く先はホストではなくこのノードへの policy で決まる。root も tailscaled も要らない。
- 入口は 2 つ。どちらもトークンは無い。
  - `-local 127.0.0.1:8810`: claude.ai からの入口。Cloudflare Tunnel が流してくる。`-access-team`・`-access-aud` を付けると、Cloudflare Access の JWT (`Cf-Access-Jwt-Assertion`) が正しいリクエストにしか答えない。
  - relay ノード自身の `:8810`: tailnet の中から。誰が呼べるかは Tailscale の policy に任せる。`-cap <名前>` を付けると、grant でその app capability を与えたノードだけに絞れる。

## Cloudflare 側 (dotfiles では宣言できないので、ここに作り方を書く。アカウント gw31415)

- Tunnel `tailnet-relay` (dashboard 管理、`--config-source cloudflare`)。ingress は `tailnet-relay.amas.dev` → `http://127.0.0.1:8810` で、originRequest の access を required (team `gw31415`、AUD は下のアプリ)。`pomerado.amas.dev` → `http://127.0.0.1:8820` (Pomerado、AUD は Access アプリ pomerado) も同じ Tunnel に載せている。残りは `http_status:404`。OCI の user unit `tailnet-relay-tunnel` が `--token-file` で動かす。
- DNS: `tailnet-relay.amas.dev` CNAME `<tunnel id>.cfargotunnel.com` (proxied)。
- Access アプリ `tailnet-relay` (self_hosted、domain `tailnet-relay.amas.dev`、policy は再利用の「プロジェクトオーナー」、managed OAuth を有効。動的登録で許すリダイレクトは dashboard の `…/ai-controls/mcp-server/oauth-callback/tailnet-relay`、`https://mcp.amas.dev/servers-callback`、claude.ai と claude.com の `/api/mcp/auth_callback`)。AUD は `config.oci.toml` の unit `tailnet-relay` の起動引数に書いてある。
- Pomerado (config.oci.toml の `tasks.pomerado`): DNS `pomerado.amas.dev` CNAME も同じ Tunnel。Access アプリ `pomerado` (self_hosted、上と同じ設定で、動的登録の戻り先の dashboard の分は `…/oauth-callback/pomerado`)。MCP サーバー `pomerado` (`https://pomerado.amas.dev/mcp`、OAuth) と、その type `mcp` の Access アプリをポータルに足し、ポータルでは default_disabled (Codemode からだけ)。
- Mac の Chrome (config.macos.toml の `tasks.chrome-mcp`): 同じ Tunnel に `chrome.amas.dev` → `http://amacbook.<tailnet>.ts.net:8931` (originRequest の access を required、AUD は Access アプリ chrome) を足している。OCI の cloudflared が MagicDNS で Mac に届く。DNS `chrome.amas.dev` CNAME も同じ Tunnel。Access アプリ `chrome` (self_hosted、tailnet-relay と同じ設定で、動的登録の戻り先の dashboard の分は `…/oauth-callback/mac-chrome`)。MCP サーバー `mac-chrome` (`https://chrome.amas.dev/mcp`、OAuth) と、その type `mcp` の Access アプリをポータルに足している。
- MCP サーバー `tailnet-relay` (HTTP URL `https://tailnet-relay.amas.dev/mcp`、OAuth) を MCP ポータル `home` (mcp.amas.dev) に足す。
- 作り直すとき: Tunnel を作り直したら token を置き直す。Access アプリを作り直したら AUD が変わるので unit `tailnet-relay` の起動引数と Tunnel の audTag を直す。
- Pi などへ移すときは、relay と `tailnet-relay:tunnel` を一緒に移し、`~/.local/share/tailnet-relay/` (ノードの鍵) と tunnel-token を持っていけば URL もノードもそのまま。

## Rex と raspi-zerow

- `rex`: 引数をそのまま `rex -S <server> …` に渡す。CLI を API に訳し直さない。rex の接続は `HTTPS_PROXY` (tsnet の SOCKS5 ループバック) で relay ノードから出る。Rex サーバーは Tailscale のログインで相手を確かめ (`allow_tailnet_members: false` なら同じログインのノードだけ)、relay ノードは Ama のログインなので通る。ホストのラベルは rex の hosts (`rex hosts`) のもの。rex は必ず `--autostart=false` で呼ぶ。付けないと、OCI の Rex サーバーが止まっていたときに rex がそれを relay の子として起こし、そのサーバーの全セッション (rex_exec も Ama のセッションも) に SOCKS5 の `HTTPS_PROXY` が漏れて、SOCKS5 を扱えない Bun (opencode) が外に出られなくなる。止まっているサーバーは、tailnet 越しの接続で login-server がきれいな環境で起こす。
- `ssh_exec`: 鍵を使わず (鍵の管理をしない方針)、Tailscale の身元で入れる SSH にだけ繋ぐ。raspi-zerow では本体ではなく、AI 専用のノード `iwd-homectl` (config/tailnet-gate、tsnet の SSH で許可リストのコマンドだけ動かす) に繋ぐ。

## Mac のスリープ (作業中は寝ない、寝ていたらリクエストの時に気づく)

- `rex_exec` のスクリプト (`rexfiles.go` の `execScript`) は、最初に端末へ OSC 7501 `state=working:id=relay-<印>` を出す (自分の id の記録なので、中で動くプログラムの報告に上書きされない)。Mac の rex-dopa-monitor (`dotops awake-monitor`) は、working の記録がある間 dopa でスリープを止める。Rex は端末のプロセスが終わると記録を消す。
- Mac では、rex-dopa-monitor が dopa を持ったうえでその id を `~/Library/Caches/rex-dopa-monitor/working` に載せたのを見てからコマンドを走らせる。10 秒で見えなければコマンドを走らせずに exit 125 で返す。
- コマンドが終わっても、その端末のプロセスグループか端末に残ったプロセス (`&`・nohup) があれば、それが全部終わるまで端末を残して working を出し続ける。呼び出しは先に返り、残りの出力は返答にある保存先に残る。
- `-wake mac=iwd-homectl:wake-mac`: `rex`・`rex_exec`・`rex_file_read`・`rex_file_write` は、mac に届ける前に `rex whoami` で確かめる (6 秒)。答えなければ iwd-homectl の `wake-mac` (Pi が USB でキーを押す) を送り、45 秒まで待つ。それでも答えなければ何もせずにエラーを返す。
- 漏れが無いことの証明 (Lean 4) と、証明の外に置いた前提は [`proof/`](proof/README.md)。

## 人が見ている端末

`rex_exec` ではリダイレクトされた処理でも作業名と実行開始を端末に表示する。終了時は正常・異常・子プロセス待ちを区別する。任意の `title` は人に見せてよい短い作業名（最大 48 文字）。コマンド本文からタイトルを作らず、未指定時は既存のラベルか「コマンド」を使う。Rex の [Program Status](https://www.superlogical.com/rex/docs/build/program-status) にも同じ作業名を付ける。進捗率は推測しない。案内は `rex_exec` の戻り値・保存ログから除き、直接の `rex capture` には残す。別のクライアントや手動シェルの標準入出力は変えない。

## 後始末 (セッションを残さない)

- 明示ラベルは Claude が `claude-<4文字>-<作業名>`、レイが `rei-<4文字>-<作業名>`。4 文字は英小文字・数字（レイは数字を 1 文字以上含む）、作業名は英小文字・数字の語をハイフンでつなぐ。呼出元のモデルを推定せず、未指定は中立の `rex-exec-<16桁の小文字16進数>`。
- `-local-rex oci` は relay と同じマシン・同じユーザーの Rex ラベルを指定する。完全一致した場合だけ `$XDG_STATE_HOME/tailnet-relay/results/`（既定は `~/.local/state/tailnet-relay/results/`）に 0600 で書き、同じディレクトリ内で rename する。OCI の /tmp は別の tmpfs で、そこへ送り返すと Rex の転送用空き容量を下回っただけで出力の保存が止まるため。未設定や別名、Mac は従来通り `rex cp` で `/tmp/rex_exec-<label>.log` へ送る。書けなければ閉じず、journal に理由を残して再試行する。

- 対話を要しないコマンドは、ふだんは `session` を指定せず `rex_exec` で走らせる。PTY があっても対話用のページャーで待ち続けないよう、実行するコマンドに限り `GIT_PAGER=cat PAGER=cat` を既定にする。コマンド内での上書きはできる。対話作業は `rex` で開き、その作業の終了確認と出力保存の直後に、自分で開いたセッションだけを ID で閉じる。
- `rex_exec` は、コマンドが終われば自分の端末 (セッションか、`session` を渡したときはタブ) を閉じる。閉じられなかったとき (呼び出しが取り消された、終わった直後に Mac が寝た) と、待ちきれずに返ったときは、relay の中の見張り (`reapWhenDone`) が終わりを待ち、出力を返答にある保存先に残してから閉じる。Mac が寝て届かない間は、消えたと決めつけずに待ち続ける (12 時間まで)。
- 見張りは relay の中にしか無いので、relay の再起動で消える。その取りこぼしと、`rex new` で開いたまま会話が消し忘れたものは、各 Rex ホストで 5 分ごとに動く rex-reap (`dotops rex-reap`、OCI は systemd の timer、Mac は launchd の agent) が消す。上の命名規則に合うセッション（Claude は従来の `claude-` 全体）のうち、初回観測からどのペインも終わったものは 2 分、プロンプトのまま変わらないものは 60 分経った次の検査で再確認して消し、動いているものと管理対象外の名前には触らない。フォールバックは候補外の画面を取得しない。候補を消す前に画面を `~/.local/state/rex-reap/captures/<セッション UUID>.log` に所有者のみの権限で保存する。接頭辞は暫定の運用規約で、作成者を認証するものではない。

## 道具

| 名前 | すること |
|---|---|
| `peers` | relay から見える tailnet のノードの一覧 (名前・アドレス・タグ・online・経路) |
| `resolve` | tailnet の DNS (MagicDNS・split DNS・外向き) で名前を引く。A/AAAA/CNAME/TXT/MX/SRV/PTR |
| `ping` | `tsmp` (既定)・`disco`・`icmp` は Tailscale の ping、`tcp` はポートへの接続時間 |
| `http_request` | HTTP(S) のリクエスト。本文はテキストか base64 |
| `rex` | `rex -S <server> <args...>` をそのまま実行 |
| `ssh_exec` | 鍵なしの SSH (iwd-homectl など) で 1 コマンド実行 |
| `tcp_check` | ポートが開いているかとバナー |

## git に置かないもの (どれも `~/.config/tailnet-relay/`、0600)

- `tunnel-token`: Tunnel `tailnet-relay` の token (`cf tunnels token get <id>`)。
- `authkey` (任意): 初回だけ使う Tailscale の auth key。無ければ journal に出るログイン URL を開いてもよい。ログインしたら消してよい (状態は `~/.local/share/tailnet-relay/`)。タグを付けないノードは鍵の期限が切れるので、管理画面で Disable key expiry にする。
- `known_hosts` (任意): あれば ssh_exec がホスト鍵を照合する。無ければ照合せず、指紋を結果に添える (WireGuard の中なので相手のノードは確か)。

## Tailscale の policy (管理画面で手で書く。この repo では宣言しない)

relay ノードはタグを持たず、Ama のログインのノード (Rex サーバーが同じログインのノードしか通さないため)。

通信も絞るときは、既定の `* → *:*` の行の `src` を `autogroup:member` にし、relay の行を足す:

```jsonc
"grants": [
  // 呼び出し: トンネルを動かすノードだけ (-cap を付けたときは app で capability も渡す)
  { "src": ["oci-ama-private-work"], "dst": ["tailnet-relay"], "ip": ["tcp:8810"],
    "app": { "github.com/gw31415/dotfiles/cap/tailnet-relay": [{}] } },
  // relay が届いてよい先
  { "src": ["tailnet-relay"], "dst": ["raspi-zerow"], "ip": ["tcp:22", "tcp:80", "icmp:*"] },
],
```

## ビルド

`CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" .`。Pi Zero W (ARMv6) 向けは `GOOS=linux GOARCH=arm GOARM=6`。tsnet を含むので 20〜30MB、常駐の RSS は 30MB ほど。

## Skydive を要求時だけ使う

`mcp.amas.dev` は既存の `tailnet-relay` 上流のうち、Cloudflare Access の JWT を確かめる入口だけに `skydive_send`・`skydive_status`・`skydive_stop` を加える。relay 自身の tailnet 側や Access の無い入口には出さない。OpenAI の [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) は同じ専用 Unix ソケットに届くもう一つの入口。Cloudflare Tunnel と別物で、片方をもう片方に中継しない。

1. 両端で利用者の `skydive-mcp` の checkout を用意し、`mise run skydive:build /絶対パス/skydive-mcp`。Mac は Developer ID Application で署名し、OCI には起床専用フックとその呼び先も 0700 で配置する。★ ChatGPT で Skydive の初期設定を済ませ、テキスト入力モードにしてマイク権限はオフにする。手で起動した Skydive は Dock から終了しておく。
   - macOS 27.3 以降は「システム設定 → プライバシーとセキュリティ → [システムとアプリの保護の上書き](https://support.apple.com/ja-jp/149699)」の「＋」で署名済みの受付を選び、「アプリを選択」で **Skydive だけ**を指定する。Mac 全体の保護は上書きしない。27.3 より前は「アクセシビリティ」を使う。
   - 受付（0.2.2 以降）を手順 4 で起動後、必要ならロック解除済みの Mac で `launchctl kill SIGUSR1 "gui/$(id -u)/dev.mise.skydive-mcp"` を一度実行する。常駐中の受付から限定的な許可を求めるだけで、許可は本人が行う。ダイアログが出ない場合は上記「＋」の「最近の要求」を確認する。ターミナルと常駐側の許可は違うことがあるため、手順 5 の `skydive_status` で再確認する。
2. ★ Mac では `role=mac`、OCI では `role=gateway` として、一度だけそれぞれ `~/.local/libexec/dotfiles/skydive-mcp pair -role "$role" -identity "$HOME/.config/skydive-mcp"`。`identity.crt` だけを相手側の同じディレクトリに `peer.crt` の名前で渡す。秘密鍵は生成した端末から出さない。証明書の期限切れ・紛失時は再ペアリング。Tailscale 内の他のノードからも受付に接続できるため、Mac で要求を通す相手をペアの OCI だけに絞る。
3. ★ OCI に `install -d -m 700 "$HOME/.local/state/skydive-mcp"`。OpenAI で個人のワークスペースに限定した専用トンネルを用意し、`~/.config/skydive-mcp/tunnel.env`（0600）に `CONTROL_PLANE_TUNNEL_ID` と `CONTROL_PLANE_API_KEY` を置く。キーはトンネルの Read・Use だけ。値はログにも Git にも残さない。
4. 先に新しい `tailnet-relay` を配置する。新しい引数を旧バイナリで読み込むと共用経路も起動できない。進行中の作業がないときに `mise bootstrap` で Mac の `skydive-mcp`、OCI の `skydive-mcp` と `skydive-tunnel` を反映。資格情報が未配置の間はトンネルだけ休止する。配置後に `systemctl --user restart dev.mise.skydive-tunnel`。OCI の実行用クライアントは [公式の管理 UI なし版](https://github.com/openai/tunnel-client/releases/tag/v0.0.23)。`systemctl --user is-active dev.mise.tailnet-relay` で確認する。`mise run mcp:sync tailnet-relay` で一覧を更新する。
5. `curl --unix-socket "$HOME/.local/state/skydive-mcp/health.sock" http://localhost/readyz` はトンネル自体の準備のみを確かめる。★ [ChatGPT のカスタム MCP](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels#connect-from-chatgpt) で接続方法に Tunnel を選び、選択済みのワークスペースと同じトンネルを紐付ける。ポータル・トンネル両入口の `skydive_status` は個別に確認する。一覧取得・状態確認・終了では Mac を起こさない。送信時にスリープ中か応答がなければ `files/mac-rex --wake-only` で wakepi の受領を確かめ、短く待って Skydive の専用経路から直接 Mac の準備状態を調べる。Rex の起動は不要。画面ロックは解除しない。最終送信後は既定 30 秒（5–120 秒）で終了し、同じ依頼への追記は `continue_from` に最新の `request_id` を付ければ同じプロセスを使う。起動からの上限は合計 300 秒。作業が済んだら `skydive_stop` に最新の `request_id` を渡して早めに閉じる。
6. `submitted` は送信操作だけを示す。`skydive_status` に `request_id` を渡し、必ず依頼先の実際の状態を別途確認する。`expect_frontmost` で確認できるのは指定したアプリへの前面切替だけで、他の処理の成功は証明しない。本人確認、上限、期限切れ、応答不明なら再送しない。Mac の `~/.local/state/skydive-mcp/receipts` は依頼 ID のハッシュと受付状態だけを持ち、再起動後の二重実行を防ぐ。

7. 導入中は `-standby` で両方の入口からの送信を、起床要求や Mac への接続より先に拒否する。起動中の受付の `skydive_status` には `standby: true` が付く。公開範囲・Mac の準備・トンネルの疎通を確認したら、OCI の `~/.config/skydive-mcp/ready` に `ready` と改行だけを本人所有、0600 で一度置き、`systemctl --user restart dev.mise.skydive-mcp` で切り替える。以後の操作で毎回ファイルを作る必要はない。このファイルを取り除いて同じ受付を再起動すれば休止に戻る。ファイルを置いても共有ポータルの権限は変わらない。
