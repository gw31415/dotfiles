#!/bin/sh
# 自動の skill-learn だけを、送出前に送信先 main のガードで検査する。
set -eu
umask 077
case "${1:-}" in
  --install)
    if git config --get core.hooksPath >/dev/null; then
      echo 'self-improve: core.hooksPath が設定済み。既存のフックには触れない' >&2
      exit 1
    fi
    dir=$(git rev-parse --path-format=absolute --git-path hooks)
    mkdir -p "$dir"
    hook="$dir/pre-push"
    # フックは写しを置く (作業ツリーの書き換えで検査が変わらないように)。
    # 前に入れたときのハッシュを .git に残し、あとで手を入れたものには触れない。
    stamp="$dir/.self-improve-pre-push.hash"
    if [ -L "$stamp" ] || { [ -e "$stamp" ] && [ ! -f "$stamp" ]; }; then
      echo "self-improve: ハッシュを保存できない: $stamp" >&2
      exit 1
    fi
    if [ -e "$hook" ] || [ -L "$hook" ]; then
      if [ -L "$hook" ] || [ ! -f "$hook" ]; then
        echo 'self-improve: 管理外の pre-push は置き換えない' >&2
        exit 1
      fi
      current=$(git hash-object --no-filters "$hook")
      # フックの配置直後に止まっていても、導入元と同じならハッシュを作り直せる。
      if cmp -s "$0" "$hook"; then
        if [ -x "$hook" ] && [ -f "$stamp" ] && [ "$current" = "$(cat "$stamp")" ]; then exit 0; fi
      elif [ ! -f "$stamp" ]; then
        echo 'self-improve: 管理外の pre-push は置き換えない' >&2
        exit 1
      elif [ "$current" != "$(cat "$stamp")" ]; then
        echo 'self-improve: 導入後に pre-push が変わったので置き換えない。導入元との差分:' >&2
        diff -u "$0" "$hook" >&2 || :
        exit 1
      fi
    fi
    tmp=$(mktemp -d "$dir/.self-improve.XXXXXXXX")
    trap 'rm -f "$tmp/hook" "$tmp/hash"; rmdir "$tmp"' EXIT
    cp "$0" "$tmp/hook"
    chmod 0700 "$tmp/hook"
    git hash-object --no-filters "$tmp/hook" >"$tmp/hash"
    mv -f "$tmp/hook" "$hook"
    mv -f "$tmp/hash" "$stamp"
    exit
    ;;
esac

tmp=$(mktemp -d)
trap 'rm -f "$tmp/guard.sh"; rmdir "$tmp"' EXIT
oid() {
  case "$1" in ''|*[!0123456789abcdef]*) return 1 ;; esac
  case "${#1}" in 40|64) return 0 ;; *) return 1 ;; esac
}
while read -r local_ref local_oid remote_ref remote_oid; do
  [ "$remote_ref" = refs/heads/main ] || continue
  oid "$local_oid" && oid "$remote_oid" || exit 1
  # main の削除と、送信先にまだ main が無い場合は検査するガードが無い。
  case "$local_oid" in *[!0]*) ;; *) continue ;; esac
  case "$remote_oid" in *[!0]*) ;; *) continue ;; esac
  if ! git cat-file -e "$remote_oid^{commit}" 2>/dev/null; then
    echo 'self-improve: 送信先 main を fetch してから再実行' >&2
    exit 1
  fi
  commits=$(git rev-list --reverse "$remote_oid..$local_oid")
  for commit in $commits; do
    subject=$(git show -s --format=%s "$commit")
    case "$subject" in skill-learn*) ;; *) continue ;; esac
    git show "$remote_oid:claude/self-improve-guard.sh" >"$tmp/guard.sh"
    if ! sh "$tmp/guard.sh" "$commit" </dev/null; then
      echo "self-improve: 検査を通らなかったため push を停止: $commit" >&2
      exit 1
    fi
  done
done
