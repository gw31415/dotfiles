# tailnet-gate

機器の中に、AI 用の入口だけを持つ tailnet のノードをもう 1 つ立てる (Go + tsnet の 1 バイナリ)。部屋の Pi では `iwd-homectl`。

- そのノード自身が SSH を受ける (tsnet の `ListenSSH`)。相手は Tailscale の身元で確かめるので、鍵は無い。通すのは同じ Tailscale ログインのノードだけ (タグの付いたノードは通さない。`-allow-login` で足せる)。
- 受けたコマンドは `SSH_ORIGINAL_COMMAND` に入れて agent-gate に渡す (sshd の ForceCommand と同じ)。許可リストは `/usr/local/lib/agent/bin` の 1 か所のまま。
- セッションだけ。ポート転送・サブシステム (sftp)・pty は無い。
- 機器の本体のノード (`raspi-zerow`) は今までどおりで、Tailscale SSH も policy の `ssh` の行も要らない。
- 使い方: tailnet の中から `ssh iwd-homectl aircon status` (ユーザー名は見ない)。claude.ai からは tailnet-relay の `ssh_exec`。

Pi への入れ方は `pi/deploy.py` の作り直す手順 7。
