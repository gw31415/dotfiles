# services:build と jisyo から呼ぶ。まだ登録していなければ何もしない。
restart_file="$HOME/.local/state/dotfiles/neoskkd-restart"

# ビルドと取得を済ませてから、印を付けて起こし直すところまでを辞書とバイナリで直列にする。
with_neoskkd_lock() (
  lock="$restart_file.lock"
  mkdir -p "${lock%/*}" || return 1
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$lock"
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
  "$@"
)

# 置き換える前に印を付ける。起こし直せなければ次回、ファイルが同じでもやり直す。
mark_neoskkd_restart() {
  touch "$restart_file"
}

start_service() (
  unit=dev.mise.$1
  restart=0
  if [ "$1" = neoskkd ] && [ -f "$restart_file" ]; then restart=1; fi
  case "$(uname -s)" in
    Darwin)
      agent="gui/$(id -u)/$unit"
      info=$(launchctl print "$agent" 2>/dev/null) || return 0
      if [ "$restart" = 1 ]; then
        launchctl kickstart -k "$agent" || return 1
      elif ! printf '%s\n' "$info" | grep -Eq '^[[:space:]]*state = running$'; then
        launchctl kickstart "$agent" || return 1
      else
        return 0
      fi
      ;;
    Linux)
      systemctl --user cat "$unit" >/dev/null 2>&1 || return 0
      # relay は claude.ai からの入り口。版が変わっても起こし直さない。
      if [ "$restart" = 1 ]; then
        action=restart
      elif systemctl --user is-active --quiet "$unit"; then
        return 0
      else
        action=start
      fi
      systemctl --user reset-failed "$unit" 2>/dev/null || :
      systemctl --user "$action" "$unit" || return 1
      ;;
    *) return 0 ;;
  esac
  if [ "$restart" = 1 ]; then rm -f "$restart_file" || return 1; fi
  echo "$unit を起こした"
)
