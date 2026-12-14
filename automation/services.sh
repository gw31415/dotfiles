# services:build と jisyo から呼ぶ。まだ登録していなければ何もしない。
restart_file="$HOME/.local/state/dotfiles/neoskkd-restart"

# 置き換える前に印を付ける。起こし直せなければ次回、ファイルが同じでもやり直す。
mark_neoskkd_restart() {
  mkdir -p "${restart_file%/*}" && touch "$restart_file"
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
