#!/bin/sh
# 必要な検査だけ、変更を適用するホストで手動実行する。
set -eu
unset CDPATH
root=$(cd -P "$(dirname "$0")/.." && pwd -P)
python=${DOTFILES_PYTHON:-python3}
cd "$root"
[ "$#" -le 1 ] || exit 2
check_automation() {
  (cd automation && GOTOOLCHAIN=local go test -mod=readonly ./... && GOTOOLCHAIN=local go vet -mod=readonly ./...)
  if [ "$(uname -s)" = Linux ]; then sh tests/dotops_install.sh; fi
}
check_relay() {
  "$python" -I tests/mac_rex.py
  # プロジェクト固有の mise 設定ではなく、呼び出し元で選んだ Go を使う。
  go_bin=$(command -v go)
  case "$go_bin" in */shims/*)
    go_bin="$(mise -C "$root" where go)/bin/go"
    ;;
  esac
  (cd config/tailnet-relay && GOTOOLCHAIN=local "$go_bin" test -mod=readonly ./...)
}
check_restore() {
  "$python" -I tests/restore.py
  "$python" -I -B tests/pi_recovery.py
}
case "${1:-}" in
  automation) check_automation ;;
  restore) check_restore ;;
  relay) check_relay ;;
  guard) sh tests/self_improve_pre_push.sh ;;
  all) check_automation; check_restore; check_relay; sh tests/self_improve_pre_push.sh ;;
  *) printf '%s\n' 'usage: sh tests/check.sh automation|restore|relay|guard|all'; exit 2 ;;
esac
