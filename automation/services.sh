# services:build と jisyo から呼ぶ。まだ登録していなければ何もしない。
restart_file="$HOME/.local/state/dotfiles/neoskkd-restart"

check_neoskkd_file() {
  if [ -L "$1" ] || { [ -e "$1" ] && [ ! -f "$1" ]; }; then
    echo "$1 は通常のファイルではない" >&2
    return 1
  fi
}

# ビルドと取得を済ませてから、印を付けて起こし直すところまでを辞書とバイナリで直列にする。
with_neoskkd_lock() (
  lock="$restart_file.lock"
  mkdir -p "${lock%/*}" || return 1
  check_neoskkd_file "$lock" || return 1
  if command -v flock >/dev/null 2>&1; then
    # 切り詰めずに開き、開いたものも同じ通常ファイルか確かめる。
    exec 9>>"$lock"
    if [ -L "$lock" ] || [ ! -f /dev/fd/9 ] || [ ! "$lock" -ef /dev/fd/9 ]; then
      echo "$lock が入れ替わった" >&2
      return 1
    fi
    flock 9 || return 1
  else
    # Mac など。強制終了で残ったときも待ち続けない。
    tries=0
    until mkdir "$lock.d" 2>/dev/null; do
      if [ "$tries" -ge 120 ]; then
        echo "$lock.d を作れない" >&2
        return 1
      fi
      sleep 1
      tries=$((tries + 1))
    done
    trap 'rmdir "$lock.d"' EXIT
    trap 'exit 1' HUP INT TERM
  fi
  check_neoskkd_file "$restart_file" || return 1
  "$@"
)

# 置き換える前に印を付ける。起こし直せなければ次回、ファイルが同じでもやり直す。
mark_neoskkd_restart() (
  check_neoskkd_file "$restart_file" || return 1
  mark=$(mktemp "$restart_file.XXXXXXXX") || return 1
  trap 'rm -f "$mark"' EXIT
  mv -f "$mark" "$restart_file"
)

# 未登録なら何もしない。マネージャーに届かなければ、配置だけ済んだことを知らせる。
service_warning() {
  echo "warning: $1 の状態を確認できない。常駐への反映は未確認" >&2
}

launch_agent_info() {
  info=$(launchctl print "$1" 2>&1) && return 0
  case "$info" in
    *"Could not find service"*) ;;
    *) service_warning "$1" ;;
  esac
  return 1
}

unit_registered() {
  load=$(systemctl --user show -p LoadState --value "$1") || {
    service_warning "$1"
    return 1
  }
  case "$load" in
    loaded) return 0 ;;
    not-found) return 1 ;;
    *) service_warning "$1"; return 1 ;;
  esac
}

start_service() (
  unit=dev.mise.$1
  restart=0
  if [ "$1" = neoskkd ]; then
    check_neoskkd_file "$restart_file" || return 1
    if [ -f "$restart_file" ]; then restart=1; fi
  fi
  case "$(uname -s)" in
    Darwin)
      agent="gui/$(id -u)/$unit"
      launch_agent_info "$agent" || return 0
      if [ "$restart" = 1 ]; then
        launchctl kickstart -k "$agent" || return 1
      elif ! printf '%s\n' "$info" | grep -Eq '^[[:space:]]*state = running$'; then
        launchctl kickstart "$agent" || return 1
      else
        return 0
      fi
      ;;
    Linux)
      unit_registered "$unit" || return 0
      # relay は claude.ai からの入り口。版が変わっても起こし直さない。
      if [ "$restart" = 1 ]; then
        action=restart
      elif systemctl --user is-active --quiet "$unit"; then
        return 0
      elif [ "$?" = 3 ]; then
        action=start
      else
        service_warning "$unit"
        return 0
      fi
      systemctl --user reset-failed "$unit" 2>/dev/null || :
      systemctl --user "$action" "$unit" || return 1
      ;;
    *) return 0 ;;
  esac
  if [ "$restart" = 1 ]; then rm -f "$restart_file" || return 1; fi
  echo "$unit を起こした"
)
