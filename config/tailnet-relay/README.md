# tailnet-relay

claude.ai のように tailnet に入っていないクライアントから、tailnet の中の機器に届くための MCP サーバー (Go の 1 バイナリ、状態は tsnet のノードの鍵だけ)。

- 自分自身が tsnet で tailnet のノード `tailnet-relay` (タグ `tag:mcp-relay`) になる。HTTP・SSH・TCP・ping・DNS は全部このノードから出るので、届く先はホストではなくこのタグの ACL で決まる。root も tailscaled も要らない。
- 入口は mcp-bridge と同じ形: ホストの Tailscale のアドレス:8810 の `/mcp` (Streamable HTTP、状態なし)、`Authorization: Bearer <token>`。Cloudflare の MCP ポータルの上流にして、トンネル `mcp-bridge:tunnel` 越しに届く。`-listen tsnet:8810` にすると relay ノード自身で待ち受ける (その場合はトンネルを動かすノードから `tag:mcp-relay:8810` への ACL が要る)。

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

- `token`: 入口のトークン (32 文字以上)。Cloudflare の MCP ポータルに登録する上流にも同じ値を入れる。
- `authkey`: 初回だけ使う Tailscale の auth key。`tag:mcp-relay` 付き・再利用なし・ephemeral なしで発行する。ログインしたら消してよい (状態は `~/.local/share/tailnet-relay/`)。
- `id_ed25519` (任意): Tailscale SSH でない機器に入るための鍵。公開鍵を相手の authorized_keys に置く。
- `known_hosts` (任意): あれば ssh_exec がホスト鍵を照合する。無ければ照合せず、指紋を結果に添える (WireGuard の中なので相手のノードは確か)。

## Tailscale の policy (管理画面で手で書く。この repo では宣言しない)

```jsonc
"tagOwners": { "tag:mcp-relay": ["autogroup:admin"] },
"grants": [
  // relay が届いてよい先だけを書く。例: 部屋の Pi の HTTP と SSH
  { "src": ["tag:mcp-relay"], "dst": ["wakepi"], "ip": ["tcp:22", "tcp:80", "icmp:*"] },
],
"ssh": [
  // Tailscale SSH で relay に入らせる機器とユーザー
  { "action": "accept", "src": ["tag:mcp-relay"], "dst": ["tag:example"], "users": ["agent"] },
],
```

relay は自分のタグに許された先にしか届かない。ただし既定の policy (`src: ["*"]` → `dst: ["*:*"]`) が残っていると tagged のノードも全部に届くので、その行の `src` を `autogroup:member` に絞ってから relay の行を足す。

## ビルド

`CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" .`。Pi Zero W (ARMv6) 向けは `GOOS=linux GOARCH=arm GOARM=6`。tsnet を含むので 20MB ほど、動かすと RSS は 40〜60MB ほど。
