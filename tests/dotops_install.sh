#!/bin/sh
set -eu
unset CDPATH
# 本物の常駐 (dev.mise.home など) を起こし直さない。
export DOTOPS_NO_RESTART=1
root=$(cd -P "$(dirname "$0")/.." && pwd -P)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
home="$tmp/home"
mkdir -p "$home" "$tmp/not-a-checkout/automation"
cp "$root/automation/install.sh" "$tmp/not-a-checkout/automation/install.sh"
if HOME="$home" sh "$tmp/not-a-checkout/automation/install.sh" >"$tmp/rejected.out" 2>&1; then
    echo "installer accepted an unverified source" >&2
    exit 1
fi
grep -F 'dotops: Git could not validate the source' "$tmp/rejected.out" >/dev/null
test ! -e "$home/.local/libexec/dotfiles/dotops"
# Keep build caches in the test runner's normal location, not the installation home.
export GOCACHE="$(go env GOCACHE)" GOMODCACHE="$(go env GOMODCACHE)"
mkdir -m 0777 "$home/.local"
if HOME="$home" sh "$root/automation/install.sh" >"$tmp/permissions.out" 2>&1; then
    echo "installer accepted a directory writable by other users" >&2
    exit 1
fi
grep -F 'dotops: directory writable by another user' "$tmp/permissions.out" >/dev/null
test ! -e "$home/.local/libexec/dotfiles/dotops"
rmdir "$home/.local"
HOME="$home" sh "$root/automation/install.sh"
bin="$home/.local/libexec/dotfiles/dotops"
test -x "$bin"
"$bin" --help >"$tmp/help"
grep -F 'awake-monitor' "$tmp/help" >/dev/null
grep -F 'claude-settings' "$tmp/help" >/dev/null
grep -F 'outcome-check' "$tmp/help" >/dev/null
printf '%s\n' '{"schema":1,"goal_ref":"fixture","criteria":[{"id":"delivery","state":"verified","evidence_ref":"fixture-destination","observed_at":"2025-01-01T00:00:00Z"}]}' |
    "$bin" outcome-check - | grep -x complete >/dev/null
revision=$(git -C "$root" rev-parse HEAD)
HOME="$home" sh "$root/claude/skills-check.sh" --revision "$revision" >"$tmp/go-catalog"
test -s "$tmp/go-catalog"
HOME="$home" sh "$root/claude/skills-check.sh" --revision "$revision" codex rex >"$tmp/rex-plan"
grep -F 'skills/rex' "$tmp/rex-plan" >/dev/null
test ! -e "$home/.agents/skills/rex"
