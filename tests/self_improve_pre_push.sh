#!/bin/sh
# 本物の Git push を各テスト専用のローカル bare repo のみに送る。
set -eu
unset CDPATH
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
root=$(cd -P "$(dirname "$0")/.." && pwd -P)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git init --quiet --bare --initial-branch=main "$tmp/remote"
git init --quiet --initial-branch=main "$tmp/local"
cd "$tmp/local"
git config user.name 'Guard test'
git config user.email 'test@example.invalid'
mkdir -p claude
cp "$root/claude/self-improve-guard.sh" claude
: > claude/lessons.md
git add claude
git commit --quiet -m 'test baseline'
git remote add origin "$tmp/remote"
git push --quiet origin main
sh "$root/claude/self-improve-pre-push.sh" --install
sh "$root/claude/self-improve-pre-push.sh" --install
printf '%s\n' '整理時の引き継ぎ' >> claude/lessons.md
git add claude/lessons.md
git commit --quiet -m 'skill-learn: test safe change'
git push --quiet origin main
ok=$(git rev-parse HEAD)
printf '%s\n' 'not owned by self-improve' > README.md
git add README.md
git commit --quiet -m 'skill-learn: test modification outside scope'
if git push --quiet origin main > "$tmp/output" 2>&1; then
  echo 'guard accepted an out-of-scope change' >&2
  exit 1
fi
grep -F '検査を通らなかったため push を停止' "$tmp/output" >/dev/null
test "$(git --git-dir="$tmp/remote" rev-parse refs/heads/main)" = "$ok"
# 前の版の写しは置き換え、管理外のフックには触れない。
hook=$(git rev-parse --path-format=absolute --git-path hooks)/pre-push
cp "$root/claude/self-improve-pre-push.sh" "$tmp/new"
echo '# 新しい版' >> "$tmp/new"
stamp="$(dirname "$hook")/.self-improve-pre-push.hash"
old=$(cat "$stamp")
sh "$tmp/new" --install
# フックを置いたところで止まり、ハッシュが前のままか、まだ無い場合。
echo "$old" > "$stamp"
sh "$tmp/new" --install
test "$(cat "$stamp")" = "$(git hash-object --no-filters "$hook")"
rm "$stamp"
sh "$tmp/new" --install
test "$(cat "$stamp")" = "$(git hash-object --no-filters "$hook")"
cmp -s "$tmp/new" "$hook"
echo '# 自分の検査' >> "$hook"
cp "$hook" "$tmp/edited"
if sh "$root/claude/self-improve-pre-push.sh" --install 2>"$tmp/output"; then
  echo '追記したフックが置き換わった' >&2
  exit 1
fi
grep -F '+# 自分の検査' "$tmp/output" >/dev/null
cmp -s "$tmp/edited" "$hook"
rm "$hook" "$(dirname "$hook")/.self-improve-pre-push.hash"
printf '#!/bin/sh\nexit 0\n' > "$hook"
if sh "$root/claude/self-improve-pre-push.sh" --install 2>/dev/null; then
  echo 'replaced an unmanaged hook' >&2
  exit 1
fi
