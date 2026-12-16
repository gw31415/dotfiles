# tailnet-gate

機器の中に、AI 用の入口だけを持つ tailnet のノードをもう 1 つ立てる (Go + tsnet の 1 バイナリ)。部屋の Pi では `iwd-homectl`。

- そのノード自身が SSH を受ける (tsnet の `ListenSSH`)。クライアント認証は Tailscale の身元を使う。クライアントの SSH 鍵は不要だが、サーバーのホスト鍵はある。通すのは同じ Tailscale ログインのノードだけ (タグの付いたノードは通さない。`-allow-login` で足せる)。
- 受けたコマンドは `SSH_ORIGINAL_COMMAND` に入れて agent-gate に渡す (sshd の ForceCommand と同じ)。許可リストは `/usr/local/lib/agent/bin` の 1 か所のまま。
- セッションだけ。ポート転送・サブシステム (sftp)・pty は無い。
- 家電ノードは Tailscale SSH も policy の `ssh` も不要。本体への管理接続（raspi-zerow）は別の Tailscale SSH 経路。
- 使い方: tailnet の中から `ssh iwd-homectl aircon status` (ユーザー名は見ない)。claude.ai からは tailnet-relay の `ssh_exec`。

Pi への入れ方は [作り直す手順](../../pi/README.md)。配備後は `mise run pi:recover --post` が下記の照合と不足分だけの反映を行う。

## Pi 再構築後の SSH ホスト鍵（OCI）

Pi やゲートの状態を作り直すと、同名でもホスト鍵が変わり得る。MCP の `ssh_exec` は OCI の SSH クライアントの登録を使わないため、MCP だけ成功しても OCI からは `knownhosts: key mismatch` で止まることがある。

1. OCI で `tailscale status` と `tailscale whois --json <現在のIP>` を照合し、復旧したノード名・所有者・IP が一致することを確認する。旧ノードとの重複や不明点があれば登録しない。
2. **管理用** `raspi-zerow` は `ssh-keygen -F raspi-zerow -l` で登録を確認。Tailscale SSH の公開鍵は `tailscale whois --json <PiのIP> | jq -r '.Node.Hostinfo.sshHostKeys[]' | ssh-keygen -lf -` で確認する。LAN の sshd は別経路。Tailscale SSH の追加認証はホスト鍵不一致とは別で、家電用には不要。
3. **家電用** `iwd-homectl` は `ssh-keygen -F iwd-homectl -f ~/.ssh/known_hosts.iwd-homectl -l` で確認。認証済みの別経路から同じゲートの指紋を取得し、OCI の `ssh-keyscan -t ecdsa <ゲートのIP> | ssh-keygen -lf -` と照合する。スキャン単独や MCP の「not checked」表示だけでは信用しない。
4. 照合できたものだけ、各ファイルの該当ホスト行を新しい公開鍵に差し替える。他のホストの登録やファイルの権限は維持し、鍵検証は無効化しない。
5. OCI の通常経路で `ssh -F ~/.ssh/config iwd-homectl help` が終了コード 0 で `wake-mac` や `lamp` を返せば、家電用 SSH の確認は完了。これは機器の動作確認ではなく、起床や点灯操作は不要。
