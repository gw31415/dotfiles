# services:build と jisyo から呼ぶ。まだ登録していなければ何もしない。
start_service() (
  unit=dev.mise.$1
  changed=$2
  case "$(uname -s)" in
    Darwin)
      agent="gui/$(id -u)/$unit"
      info=$(launchctl print "$agent" 2>/dev/null) || return 0
      if [ "$changed" = 1 ]; then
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
      if [ "$1" = neoskkd ] && [ "$changed" = 1 ]; then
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
  echo "$unit を起こした"
)
