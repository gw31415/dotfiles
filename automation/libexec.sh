# install.sh と services:build で同じ配置先を用意する (set -eu で読み込む)。
umask 077
[ -n "${HOME:-}" ] && [ "${HOME#"/"}" != "$HOME" ] && [ "$HOME" != "/" ] || {
  echo "dotops: HOME must be an absolute user directory" >&2
  exit 2
}
platform=$(uname -s)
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
