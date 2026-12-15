#!/bin/sh
# 正規の入力だけで二つの検査が揃うことをネットワークなしで確かめる。
set -eu
gate=$(dirname "$0")/verify-workspace.sh
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
export PATH="$d:$PATH"
cat > "$d/gh" <<'SH'
#!/bin/sh
set -eu
[ "$1 $2 $3 $4" = "api --hostname github.com repos/gw31415/rsplug.nvim" ]
jq -n --arg name "$owner/rsplug.nvim" --arg owner "$owner" \
    '{full_name:$name,owner:$owner,html_url:("https://github.com/"+$name),archived:false,disabled:false,visibility:"public",private:false,fork:false}' | jq "$identity"
SH
cat > "$d/mekiki" <<'SH'
#!/bin/sh
set -eu
case "$*" in
  'verify --repo gw31415/rsplug.nvim --json') test=$auto; eco=crates; target=gw31415/rsplug.nvim ;;
  'verify --repo gw31415/rsplug.nvim --ecosystem github --json') test=$github; eco=github; target=gw31415/rsplug.nvim ;;
  'verify --repo gw31415/rsplug.nvim --package rsplug --ecosystem crates --json') test=$registry; eco=crates; target=rsplug ;;
  *) exit 2 ;;
esac
jq -n --arg target "$target" --arg eco "$eco" '
  {target:$target,ecosystem:$eco,resolved_repo:"gw31415/rsplug.nvim",status:"Pass",recommended_action:"install",
   risk_flags:[],checks:("existence typosquatting package_status archive_status repository_backlink slopsquatting known_vulnerabilities openssf_scorecard license install_hooks prompt_injection"
     | split(" ") | map({name:.,status:"Pass"}))}
  | if .ecosystem=="crates" and .target!="rsplug" then
      .status="Fail"|.recommended_action="reject"|.risk_flags=["target_missing","no_registry_repo_link"]|.checks[0].status="Fail"
    elif .target=="rsplug" then .checks[4].detail="registry links to gw31415/rsplug.nvim"
    else . end' | jq "$test"
SH
chmod +x "$d/gh" "$d/mekiki"
export auto=. github=. registry=. identity=. owner=gw31415
repo=gw31415/rsplug.nvim
deny() {
  if sh "$gate" "$1" >/dev/null 2>&1; then echo "拒否漏れ: $1 $owner $auto $github $registry" >&2; exit 1; fi
}
sh "$gate" "$repo" >/dev/null
for arg in gw31415/other gx31415/rsplug.nvim gw31415x/rsplug.nvim https://github.com.evil/gw31415/rsplug.nvim "$repo/.." "$repo.git"; do
  deny "$arg"
done
owner=other deny "$repo"
identity='del(.visibility)' deny "$repo"
identity='.visibility="private"' deny "$repo"
identity='.private=true' deny "$repo"
identity='.fork=true' deny "$repo"
identity='.html_url="https://github.com.evil/gw31415/rsplug.nvim"' deny "$repo"
auto='.checks[1].status="Warn"' deny "$repo"
auto='.checks[6].status="Warn" | .checks[6].detail="advisories found"' deny "$repo"
registry='del(.checks[4].detail)' deny "$repo"
registry='.checks[4].detail="not applicable"' deny "$repo"
auto='.risk_flags+=["typosquatting_suspected"]' deny "$repo"
github='.status="Fail"' deny "$repo"
github='del(.checks[0])' deny "$repo"
registry='.resolved_repo="other/rsplug.nvim"' deny "$repo"
registry='.checks[4].status="Warn"' deny "$repo"
registry='.checks[6].status="Warn"' deny "$repo"
registry='.risk_flags=["known_vulnerabilities"]' deny "$repo"
registry='empty' deny "$repo"
echo 'verify-workspace: 1 positive, 24 negative'
