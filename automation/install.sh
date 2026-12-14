#!/bin/sh
# ビルド時だけ Go とシェルを使う。稼働中の各サービスは実行ファイルを直接呼ぶ。
set -eu
umask 077
unset CDPATH
root=$(cd -P "$(dirname "$0")" && pwd -P)
[ -n "${HOME:-}" ] && [ "${HOME#"/"}" != "$HOME" ] && [ "$HOME" != "/" ] || {
  echo "dotops: HOME must be an absolute user directory" >&2
  exit 2
}
repo=$(cd -P "$root/.." && pwd -P)
tracked=$(git -C "$root" rev-parse --show-toplevel) || {
  echo "dotops: Git could not validate the source" >&2
  exit 2
}
[ "$tracked" = "$repo" ] || {
  echo "dotops: automation does not belong to the expected Git source" >&2
  exit 2
}
status=$(git -C "$root" status --porcelain --untracked-files=all --ignored=matching -- .) || {
  echo "dotops: Git could not validate the source" >&2
  exit 2
}
[ -z "$status" ] || {
  echo "dotops: commit or remove local automation changes before installing" >&2
  exit 2
}
platform=$(uname -s)
if [ "$platform" = Darwin ]; then
  identity=${DOTOPS_CODESIGN_IDENTITY:-Developer ID Application}
  # 新しいMacでは証明書を復元してからこの段階に進む。ad-hocには落とさない。
  case "$identity" in -|'') echo "dotops: Developer ID Application is required" >&2; exit 2 ;; esac
  if ! /usr/bin/security find-identity -v -p codesigning | grep -q 'Developer ID Application:'; then
    echo "dotops: restore the Developer ID Application identity before enabling host automation" >&2
    exit 2
  fi
fi
uid=$(id -u)
private_linux_group() {
  # Ubuntu の .local は 775 のことがある。ユーザー専用の primary group だけを許す。
  [ "$platform" = Linux ] && [ "$1" = "$HOME/.local" ] || return 1
  gid=$(stat -c '%g' "$1") && [ "$gid" = "$(id -g)" ] || return 1
  entry=$(getent group "$gid") || return 1
  name=${entry%%:*}
  [ "$name" = "$(id -un)" ] && [ -z "${entry##*:}" ] || return 1
  accounts=$(getent passwd) || return 1
  printf '%s
' "$accounts" | awk -F: -v g="$gid" -v u="$uid" '
    $4 == g { if ($3 == u) own = 1; else other = 1 }
    END { exit !(own && !other) }
  '
}
dest="$HOME/.local/libexec/dotfiles"
for path in "$HOME/.local" "$HOME/.local/libexec" "$dest"; do
  if [ -L "$path" ] || { [ -e "$path" ] && [ ! -d "$path" ]; }; then
    printf 'dotops: not an owned directory path: %s\n' "$path" >&2
    exit 2
  fi
  [ -d "$path" ] || mkdir "$path"
  case "$platform" in
    Darwin) attrs=$(stat -f '%u %Lp' "$path") ;;
    *)      attrs=$(stat -c '%u %a' "$path") ;;
  esac
  owner=${attrs%% *}
  perms=${attrs#* }
  case "$perms" in *[!0-7]*|'') exit 2 ;; esac
  if [ "$owner" != "$uid" ] || [ "$((0$perms & 002))" -ne 0 ] ||
      { [ "$((0$perms & 020))" -ne 0 ] && ! private_linux_group "$path"; }; then
    printf 'dotops: directory writable by another user: %s
' "$path" >&2
    exit 2
  fi
done
if [ -L "$dest/dotops" ] || { [ -e "$dest/dotops" ] && [ ! -f "$dest/dotops" ]; }; then
  echo "dotops: refusing to overwrite a non-regular installation" >&2
  exit 2
fi
tmp=$(mktemp -d "$dest/.install.XXXXXXXX")
trap 'rm -f "$tmp/dotops"; rmdir "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
cd "$root"
revision=$(git rev-parse HEAD)
CGO_ENABLED=0 GOWORK=off GOTOOLCHAIN=local go build -mod=readonly -trimpath \
  -ldflags "-s -w -X main.revision=$revision" -o "$tmp/dotops" ./cmd/dotops
chmod 0755 "$tmp/dotops"
case "$platform" in
  Darwin)
    /usr/bin/codesign --force --sign "$identity" --timestamp=none "$tmp/dotops"
    /usr/bin/codesign --verify --strict "-R=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists" "$tmp/dotops"
    ;;
esac
"$tmp/dotops" --help >/dev/null
mv -f "$tmp/dotops" "$dest/dotops"
printf 'installed dotops (%s)\n' "$(git rev-parse --short HEAD)"
# 常駐しているものは新しいバイナリで起こし直す (読み込まれていなければ何もしない)。
# systemctl・launchctl は HOME ではなく本物のユーザーのマネージャーに届くので、試験 (DOTOPS_NO_RESTART=1) では触らない。
[ "${DOTOPS_NO_RESTART:-}" = 1 ] && exit 0
case "$platform" in
  Darwin)
    for label in dev.mise.rex-dopa-monitor; do
      if launchctl print "gui/$uid/$label" >/dev/null 2>&1; then
        launchctl kickstart -k "gui/$uid/$label" && echo "restarted $label" || echo "warning: $label を起こし直せない" >&2
      fi
    done
    ;;
  Linux)
    for unit in dev.mise.home; do
      if systemctl --user is-active --quiet "$unit" 2>/dev/null; then
        systemctl --user restart "$unit" && echo "restarted $unit" || echo "warning: $unit を起こし直せない" >&2
      fi
    done
    ;;
esac
