# tailnet-relay

claude.ai のように tailnet に入っていないクライアントから、tailnet の中の機器に届くための MCP サーバー (Go の 1 バイナリ、状態は tsnet のノードの鍵だけ)。

- 自分自身が tsnet で tailnet のノード `tailnet-relay` になる。HTTP・SSH・TCP・ping・DNS は全部このノードから出るので、届く先はホストではなくこのノードへの policy で決まる。root も tailscaled も要らない。
- 入口は relay ノード自身の `:8810/mcp` (Streamable HTTP、状態なし) だけ。トークンは無く、誰が呼べるかは Tailscale に任せる: policy でこのポートに届くノードなら呼べる。`-cap <名前>` を付けると、policy の grant でその app capability を与えたノードだけに絞れる。
- Cloudflare の MCP ポータルの上流にして、トンネル `mcp-bridge:tunnel` (Mac・OCI のホストの tailscaled 越し) から届く。Tailscale から見た呼び出し元はトンネルを動かすノードなので、その先の人の認証はポータル側 (Cloudflare Access) が担う。

## 道具

| 名前 | すること |
|---|---|
| `peers` | relay から見える tailnet のノードの一覧 (名前・アドレス・タグ・online・経路) |
| `resolve` | tailnet の DNS (MagicDNS・split DNS・外向き) で名前を引く。A/AAAA/CNAME/TXT/MX/SRV/PTR |
| `ping` | `tsmp` (既定)・`disco`・`icmp` は Tailscale の ping、`tcp` はポートへの接続時間 |
| `http_request` | HTTP(S) のリクエスト。本文はテキストか base64 |
| `ssh_exec` | SSH で 1 コマンド実行。Tailscale SSH の機器は鍵なし、普通の sshd には `id_ed25519` を使う |
| `tcp_check` | ポートが開いているかとバナー |

## git に置かないもの (どれも `~/.config/tailnet-relay/`、0600)

- `authkey` (任意): 初回だけ使う Tailscale の auth key。無ければ journal に出るログイン URL を開いてもよい。ログインしたら消してよい (状態は `~/.local/share/tailnet-relay/`)。タグを付けないノードは鍵の期限が切れるので、管理画面で Disable key expiry にする。
- `id_ed25519` (任意): Tailscale SSH でない機器に入るための鍵。公開鍵を相手の authorized_keys に置く。
- `known_hosts` (任意): あれば ssh_exec がホスト鍵を照合する。無ければ照合せず、指紋を結果に添える (WireGuard の中なので相手のノードは確か)。

## Tailscale の policy (管理画面で手で書く。この repo では宣言しない)

今は絞っていない (2026-12-05、tailnet の中なら無制限でよいという方針)。既定の allow-all のままで、relay はどこにでも届き、どのノードからでも呼べる。絞るときは `-tags tag:mcp-relay` で起動し直して、たとえば:

```jsonc
"tagOwners": { "tag:mcp-relay": ["autogroup:admin"] },
"grants": [
  // 呼び出し: トンネルを動かすノードだけ (-cap を付けたときは app で capability も渡す)
  { "src": ["oci-ama-private-work"], "dst": ["tag:mcp-relay"], "ip": ["tcp:8810"],
    "app": { "github.com/gw31415/dotfiles/cap/tailnet-relay": [{}] } },
  // relay が届いてよい先
  { "src": ["tag:mcp-relay"], "dst": ["wakepi"], "ip": ["tcp:22", "tcp:80", "icmp:*"] },
],
"ssh": [
  { "action": "accept", "src": ["tag:mcp-relay"], "dst": ["tag:example"], "users": ["agent"] },
],
```

既定の `* → *:*` の行が残っていると tagged のノードも全部に届くので、絞るときはその行の `src` を `autogroup:member` にする。

## ビルド

`CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" .`。Pi Zero W (ARMv6) 向けは `GOOS=linux GOARCH=arm GOARM=6`。tsnet を含むので 20〜30MB、常駐の RSS は 30MB ほど。
