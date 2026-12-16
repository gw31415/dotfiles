---
name: "mcp-portal"
description: "Cloudflare Zero Trust の MCP サーバーポータル (mcp.amas.dev) に MCP サーバーを足す・外す・直すときと、claude.ai のコネクタをポータルにまとめるときに使う。登録、Access の設定、OAuth の承認、ポータル経由で見えないときの原因の切り分けを扱う。"
---

# MCP サーバーポータル (mcp.amas.dev)

実行場所: oci (cf CLI と API トークンは OCI にある)。cf の一般的な使い方は `cloudflare-cf` スキル、OCI への入り方は `reach` スキル。

mcp.amas.dev は Cloudflare Zero Trust の MCP サーバーポータル。claude.ai には「Amas mcp」と「Amas MCP Codemode」の 2 つのコネクタとして入っている。見え方はポータルの `code_mode` で決まる。`opt_in` なら「Amas mcp」は道具をそのまま並べ、「Amas MCP Codemode」(URL に `?codemode=search_and_execute`) は search / execute の 2 つだけを出す。`default_on` だと両方が search / execute だけになり (URL に `?codemode=off` を付けたコネクタを除く)、1 回だけの呼び出しをじかにできなくなる。使い分けは `reach` スキル。中身のサーバー (upstream) はダッシュボード側の設定で、dotfiles には無い。

## MCP を入れるときの既定

MCP サーバーはどのマシンの Claude Code にも `claude mcp add` で登録しない (~/.claude.json に入り、dotfiles に残らず、claude.ai からも見えない)。このポータルの upstream にして、claude.ai の 2 つのコネクタから使う。stdio だけのサーバーは OCI で HTTP にして常駐させ (宣言は `machine-config` スキル)、Tunnel と Access の内側に置いてから下の「サーバーを足す」に進む。

## 前準備

- Cloudflare のアカウントが 2 つあるので、`cf` は `CLOUDFLARE_ACCOUNT_ID` を指定して呼ぶ (値は `cf auth whoami` やダッシュボードの URL で確かめる)。
- claude.ai のクラウド環境からは mcp.amas.dev や *.workers.dev に届かないことがある (プロキシが 403 を返す)。疎通や OAuth メタデータの確認は OCI から curl する。

## ポータルに向くか

upstream にできるのは、URL で届く MCP サーバーで、OAuth なら動的クライアント登録 (DCR) か Client ID Metadata Document (CIMD) を受け付けるもの。OCI から `curl -s https://<host>/.well-known/oauth-protected-resource` と `.../.well-known/oauth-authorization-server` を見る。`registration_endpoint` があれば DCR (下の「サーバーを足す」のまま)。無くて `client_id_metadata_document_supported: true` なら CIMD (下の「DCR が無く CIMD だけのとき」)。

- 向かない: Anthropic が動かすコネクタ (Gmail、Google Calendar、Google Drive、Microsoft 365、Claude Docs、Artifacts)。アプリの機能がそのコネクタ自体に依存している。
- 向かない: OAuth メタデータを出さないもの (Dropbox)。
- CIMD だけ: ElevenLabs (https://api.elevenlabs.io/v1/mcp)。
- 様子見: DCR はあるが、許可したクライアントしか通さないかもしれないもの (Figma)。
- 自作の Workers の MCP (Knowledge Hub、QB History) と Cloudflare 公式の https://mcp.cloudflare.com/mcp は向く。claude.ai の旧「Cloudflare Developer Platform」コネクタは非推奨なので、こちらに置き換える。

## サーバーを足す

1. サーバーを登録する。
   ```sh
   cf mcp servers create --id <id> --name <名前> --hostname https://<host>/mcp --description "<説明>" --auth-type oauth
   ```
2. **そのサーバー専用の Access アプリ (type `mcp`) とポリシーを作る。** 無いとポータルに足しても誰にも見えない。
   ```sh
   cf zero-trust access applications create --body '{"type":"mcp","name":"<名前>","destinations":[{"type":"via_mcp_server_portal","mcp_server_id":"<id>"}],"session_duration":"336h","allowed_idps":["8a69cfbf-7194-4d14-83ed-2e7fc468c5c8"],"policies":[{"id":"<再利用ポリシーの id>","precedence":1}]}'
   ```
   再利用ポリシーの id は既存のサーバー (tailnet-relay など) の Access アプリから `cf zero-trust access applications get` で取る。`session_duration` は 336h (14 日) にする。省くと既定の 24h になり、毎日つなぎ直しが要る。
3. ポータルに足す。`cf mcp portals update` は PUT なので、先に `cf mcp portals read` で今の内容を取り、ファイルに残してから、`name`、`hostname`、`description`、`code_mode`、`secure_web_gateway`、既存の `servers` を全部入れた本体で送る。抜けた項目は消える。`code_mode` は今の値のまま送る。
4. 管理者の OAuth: ダッシュボードの Zero Trust → Access controls → AI controls → MCP servers で、そのサーバーの ︙ → Re-authenticate server。サーバーごとのページへの直リンクは無いので、Ama には一覧のページ `https://dash.cloudflare.com/<account-id>/one/access-controls/ai-controls` を渡し、押すボタンを書く。
5. `cf mcp servers read <id>` で状態が ready になり、ツール数が出ていることを確かめる。

## 期限の設定 (今の値を保つ)

- ポータルの Access アプリ (type `mcp_portal`、mcp.amas.dev) は `oauth_configuration.grant` を `session_duration: 2160h` (リフレッシュトークン 90 日)・`access_token_lifetime: 15m` にしてある。これが無いと 24h ごとに claude.ai のコネクタが切れる。`dynamic_client_registration.allowed_uris` に `https://claude.ai/api/mcp/auth_callback` と `https://claude.com/api/mcp/auth_callback` が要る。 ChatGPT (https://chatgpt.com/plugins でカスタム MCP として足す) 用に `https://chatgpt.com/connector/oauth/*` も入れてある (2026-12-14、Ama の了承)。Access は `authorization_response_iss_parameter_supported` を出さないので、ChatGPT はコネクタごとの戻り先 `connector/oauth/<id>` を使う。末尾の `/*` は Access が受け付ける。ChatGPT からは Secure MCP Tunnel ではなく公開の mcp.amas.dev に直接つなぐ。
- サーバーごとの Access アプリ (type `mcp`) はどれも `session_duration: 336h`。
- Access アプリはどれも `allowed_idps` を Cloudflare のログイン (`8a69cfbf-7194-4d14-83ed-2e7fc468c5c8`) だけにしてある (2026-12-12)。ワンタイム PIN のログインは消した (2026-12-12、Ama の了承)。新しく作るアプリにも `allowed_idps` を付ける。省くと、あとでログイン方法が増えたときにそれも受け付けてしまう。
- `cf zero-trust access applications update` は PUT なので、`get` の結果をファイルに残してから全部入れて送り、これらの値を落とさない。

## DCR が無く CIMD だけのとき

ポータルは CIMD を扱えないので、手動 OAuth (事前登録のクライアント) として登録し、client_id に自前の CIMD 文書の URL を使う。

1. CIMD 文書を Worker `mcp-oauth-clients` に足す。URL は `https://mcp-oauth-clients.gw31415.workers.dev/<id>.json`。ソースは OCI の `~/.local/share/mcp-oauth-clients/index.js` で、`CLIENTS` に 1 行足すだけ。文書の中身は `client_id` (その URL 自身)、`client_name`、`redirect_uris` に共有の戻り先 `https://oauth-callbacks.cloudflareaccess.com/cdn-cgi/access/outbound-oauth-callback`、`grant_types` に `authorization_code` と `refresh_token`、`token_endpoint_auth_method: none`。
   - `cf deploy` は dev server (wrangler など) が無いと通らない。ポータルの Cloudflare API の `execute` で `PUT /accounts/<account-id>/workers/scripts/mcp-oauth-clients` に、`metadata` (`main_module`、`compatibility_date`) と `index.js` (`application/javascript+module`) を FormData で送る。
2. 手動 OAuth で登録する。`cf mcp servers create --auth-type oauth --is-shared-oauth-callback-enabled true` に、`cf mcp servers create --help` の手動 OAuth (pre-registered client) の項にある JSON を付ける。`auth_mode` は `manual`、`config` に upstream の `.well-known/oauth-authorization-server` から写した `issuer`・`authorization_endpoint`・`token_endpoint`、`registration_info` に `client_id` (上の CIMD 文書の URL)・`token_endpoint_auth_method: none`・`scope` (`scopes_supported` から)。`--client-secret` は手動のとき必須だが、`none` なので使われない (ダミーの文字列でよい)。
3. あとは「サーバーを足す」の 2〜5 と同じ。upstream の画面にはアプリ名として `client_name` が出る。

## 道具一覧の更新

- 上流の道具を変えたとき (Knowledge Hub などをデプロイしたあと)、ポータルは DCR の上流を約 2 時間ごとに管理者の資格で自分で取り直す。待てないときは `mise run mcp:sync` (全部) か `mise run mcp:sync <id>` で今すぐ取り直す。各サーバーの状態、認証、道具の数を表で出し、ready でないものがあれば exit 1。Ama の操作は要らない。
- 状態が Sync required などになったら、管理者の承認が切れている。下の 4 の再承認だけが Ama の操作になる。
- on_behalf (利用者ごとの認可) のサーバーは、利用者がオンにしたとき (warmup) の一覧をポータルが利用者ごとに持ち続け、上の取り直しでは変わらない。新しい会話でも Codemode でも古いまま。道具を変えたら取り直しのあと、claude.ai の会話から `portal_toggle_single_server` でそのサーバーを `untoggle` → `toggle` する (OAuth は聞かれない。片方のコネクタで両方に効く)。効いたかは Codemode の `portal_codemode_search` でその場で確かめる。
- それ以外は、claude.ai 側は新しい会話なら新しい一覧が見える。Codemode は動いている会話でもその場で引く。

## waiting のまま進まないとき

upstream 自身が Cloudflare Access の managed OAuth で守られている (Knowledge Hub など) と、DCR で登録できる戻り先が `oauth_configuration.dynamic_client_registration.allowed_uris` に絞られている。そこに次の 2 つを足す。

- 管理者用: `https://dash.cloudflare.com/<account-id>/one/access-controls/ai-controls/mcp-server/oauth-callback/<server-id>`
- 利用者用: `https://<portal-host>/servers-callback` (共有の戻り先を使わない設定のとき)

参考までに、手動 OAuth の共有の戻り先は `https://oauth-callbacks.cloudflareaccess.com/cdn-cgi/access/outbound-oauth-callback`。

`cf zero-trust access applications update` も PUT なので、`get` の結果をそのまま保存し、`allowed_uris` だけ書き足した全体を送る。Access の設定変更なので、送る前に Ama の了承を取る。

## claude.ai から見えるようにする

- サーバーは on_behalf (利用者ごとの認可) なので、利用者がサーバーごとに承認する。承認は **claude.ai のコネクタごと** に要る。「Amas mcp」と「Amas MCP Codemode」は別々。
- 承認ページは `portal_toggle_servers` ツールを呼ぶと返る `https://mcp.amas.dev/authorize?elicitationId=...` の URL。2 つのコネクタそれぞれで呼び、その URL をそのまま Ama に渡す (Ama は画面を辿らないので、最後の画面の URL を渡す)。
- 動いている会話のツール一覧は、コネクタをつなぎ直しても増えない。確かめるときは Codemode の `portal_codemode_search` でツール名を探し、`portal_codemode_execute` で読むだけのツール (whoami、一覧、状態など) を実際に呼ぶ。`portal_list_servers` が古いまま「not found or no longer authorized」を返すのも同じ理由のことがある。
- 確かめたあと、置き換え前の個別コネクタは Ama が https://claude.ai/settings/connectors で外す (Claude からは外せない)。
