#!/bin/sh
# Blood は nvim-treesitter 未収録。公式ミラーの生成済みパーサーとクエリを同じ版で揃える。
set -eu
src=$(mise where http:tree-sitter-blood)
rev=${src##*/}
case $(uname -s) in
    Darwin) root="$HOME/Library/Application Support/kakehashi"; ext=dylib ;;
    Linux) root="${XDG_DATA_HOME:-$HOME/.local/share}/kakehashi"; ext=so ;;
    *) exit 0 ;;
esac
root=${KAKEHASHI_DATA_DIR:-$root}
parser="$root/parser/blood.$ext"
query="$root/queries/blood/highlights.scm"
stamp="$root/queries/blood/.blood-revision"
if [ -s "$parser" ] && [ -s "$query" ] && [ "$(cat "$stamp" 2>/dev/null || :)" = "$rev" ]; then
    exit 0
fi
mkdir -p "$root/parser" "$root/queries/blood"
work=$(mktemp -d "$root/.blood.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
tree-sitter build -o "$work/blood.$ext" "$src"
cp "$src/queries/highlights.scm" "$work/highlights.scm"
printf '%s\n' "$rev" > "$work/revision"
mv "$work/blood.$ext" "$parser"
mv "$work/highlights.scm" "$query"
mv "$work/revision" "$stamp"
