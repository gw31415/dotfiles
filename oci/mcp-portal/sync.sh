#!/bin/sh
# mise run mcp:sync [<server-id>...] の本体。MCP サーバーポータル (mcp.amas.dev) の上流の道具一覧を
# 今すぐ取り直し、各サーバーの状態を表で出す。id を省くと全部。どれかが ready でなければ exit 1。
# ポータルは DCR の上流を約 2 時間ごとに自分で取り直すので、待てないときだけ使う。
# 手順の全体は oci/plugins/oci/skills/mcp-portal/SKILL.md。cf のログイン (cf auth login) が要る。
set -eu
acct=$(cf auth whoami 2>/dev/null | jq -r '.accounts[]? | select(.name == "gw31415") | .id')
[ -n "$acct" ] || { echo "error: cf でアカウント gw31415 が見えない (cf auth login が要る)" >&2; exit 1; }
export CLOUDFLARE_ACCOUNT_ID="$acct"

list=$(cf mcp servers list 2>/dev/null)
[ $# -gt 0 ] || set -- $(printf '%s' "$list" | jq -r '.[].id')

err=0
for id; do
  cf mcp servers sync "$id" >/dev/null 2>&1 || { echo "error: $id: 取り直しに失敗" >&2; err=1; }
done

# sync の返事には認証の状態が入らないので、一覧を取り直して見る。
printf '%s' "$(cf mcp servers list 2>/dev/null)" | jq -r --args '
  ($ARGS.positional) as $ids
  | ["id", "status", "auth", "tools", "last_synced", "error"],
    (.[] | select(.id as $i | $ids | index($i))
      | [.id, .status, (.authentication_status // "-"), (.tools | length | tostring),
         (.last_successful_sync // .last_synced // "-"), (.error // "")])
  | @tsv' "$@" | column -t -s "$(printf '\t')"

bad=$(cf mcp servers list 2>/dev/null | jq -r --args '.[] | select(.id as $i | $ARGS.positional | index($i)) | select(.status != "ready") | .id' "$@")
if [ -n "$bad" ]; then
  echo "ready でないサーバー: $bad" >&2
  echo "管理者の承認切れなら、ダッシュボードの MCP servers で ︙ → Re-authenticate server (SKILL.md の「サーバーを足す」4)。" >&2
  err=1
fi
exit "$err"
