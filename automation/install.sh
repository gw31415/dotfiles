#!/bin/sh
# ビルド時だけ Go とシェルを使う。稼働中の各サービスは実行ファイルを直接呼ぶ。
set -eu
umask 077
unset CDPATH
root=$(cd -P "$(dirname "$0")" && pwd -P)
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
. "$root/libexec.sh"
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
. "$root/services.sh"
case "$platform" in
  Darwin)
    for label in dev.mise.rex-dopa-monitor; do
      if launch_agent_info "gui/$uid/$label"; then
        launchctl kickstart -k "gui/$uid/$label" && echo "restarted $label" || echo "warning: $label を起こし直せない" >&2
      fi
    done
    ;;
  Linux)
    for unit in dev.mise.home; do
      unit_registered "$unit" || continue
      if systemctl --user is-active --quiet "$unit"; then
        systemctl --user restart "$unit" && echo "restarted $unit" || echo "warning: $unit を起こし直せない" >&2
      elif [ "$?" != 3 ]; then
        service_warning "$unit"
      fi
    done
    ;;
esac
