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
    if [ -e "$hook" ] || [ -L "$hook" ]; then
      if [ ! -L "$hook" ] && [ -x "$hook" ] && cmp -s "$0" "$hook"; then exit 0; fi
      echo 'self-improve: 既存の pre-push は置き換えない' >&2
      exit 1
    fi
    tmp=$(mktemp "$dir/.self-improve.XXXXXXXX")
    trap 'rm -f "$tmp"' EXIT
    cp "$0" "$tmp"
    chmod 0700 "$tmp"
    ln "$tmp" "$hook"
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
  case "$local_oid" in *[!0]*) ;; *) continue ;; esac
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
