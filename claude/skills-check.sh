#!/bin/sh
# mise run skills:check の本体。repo のルートで実行する。構成の誤りは exit 1、claude.ai 側とのずれは警告だけ。
set -eu
m=.claude-plugin/marketplace.json
err=0
warn() { echo "warning: $*" >&2; }
fail() { echo "error: $*" >&2; err=1; }

jq -e . "$m" >/dev/null || { echo "error: $m が JSON として読めない" >&2; exit 1; }

dup=$(jq -r '.plugins[].name' "$m" | sort | uniq -d)
[ -z "$dup" ] || fail "目録にプラグイン名の重複: $dup"

# 相対パスのプラグイン: フォルダ、plugin.json の名前、SKILL.md の名前を確かめる。
jq -r '.plugins[] | select(.source | type == "string") | "\(.name)\t\(.source)"' "$m" |
while IFS="$(printf '\t')" read -r name src; do
  case "$src" in ./*) ;; *) echo "error: $name: source は ./ で始める ($src)" >&2; echo x >>"${TMPDIR:-/tmp}/skills-check.$$"; continue ;; esac
  pj="$src/.claude-plugin/plugin.json"
  if [ ! -f "$pj" ]; then echo "error: $name: $pj が無い" >&2; echo x >>"${TMPDIR:-/tmp}/skills-check.$$"; continue; fi
  [ "$(jq -r .name "$pj")" = "$name" ] || { echo "error: $name: plugin.json の name が違う" >&2; echo x >>"${TMPDIR:-/tmp}/skills-check.$$"; }
  found=0
  for sk in "$src"/skills/*/SKILL.md; do
    [ -f "$sk" ] || continue
    found=1
    dir=$(basename "$(dirname "$sk")")
    fm=$(sed -n '2,/^---$/p' "$sk" | sed -n 's/^name: *"\{0,1\}\([^"]*\)"\{0,1\} *$/\1/p' | head -1)
    [ "$fm" = "$dir" ] || { echo "error: $sk: frontmatter の name ($fm) がフォルダ名 ($dir) と違う" >&2; echo x >>"${TMPDIR:-/tmp}/skills-check.$$"; }
    sed -n '2,/^---$/p' "$sk" | grep -q '^description:' || { echo "error: $sk: description が無い" >&2; echo x >>"${TMPDIR:-/tmp}/skills-check.$$"; }
  done
  [ "$found" = 1 ] || { echo "error: $name: $src/skills/ にスキルが無い" >&2; echo x >>"${TMPDIR:-/tmp}/skills-check.$$"; }
done
if [ -f "${TMPDIR:-/tmp}/skills-check.$$" ]; then rm -f "${TMPDIR:-/tmp}/skills-check.$$"; err=1; fi

# repo にあるのに目録に無いプラグイン。
for pj in $(find claude oci pi macos -path '*/plugins/*/.claude-plugin/plugin.json' 2>/dev/null); do
  src="./${pj%/.claude-plugin/plugin.json}"
  jq -e --arg s "$src" '.plugins[] | select(.source == $s)' "$m" >/dev/null || fail "$src が目録に無い"
done

# claude.ai から同期されたプラグインとの差 (Claude Code を一度起動した後でないと古い)。
for man in "$HOME"/.claude/plugins/synced/*/manifest.json; do
  [ -f "$man" ] || { warn "同期されたプラグインの一覧が無い (Claude Code を起動すると作られる)"; break; }
  jq -r '.plugins[].name' "$m" | while read -r name; do
    from=$(jq -r --arg n "$name" '.plugins[] | select(.name == $n) | .marketplaceName' "$man" | head -1)
    case "$from" in
      dotfiles) ;;
      "") warn "$name: claude.ai でまだインストールされていない (Customize → Plugins → dotfiles)" ;;
      *) warn "$name: 別のマーケットプレイス ($from) から入っている。dotfiles の方を入れて $from を外す" ;;
    esac
  done
  jq -r '.plugins[] | select(.marketplaceName != "dotfiles") | "\(.name)\t\(.marketplaceName)"' "$man" |
  while IFS="$(printf '\t')" read -r name from; do
    jq -e --arg n "$name" '.plugins[] | select(.name == $n)' "$m" >/dev/null || echo "note: $name ($from) は目録の外から入っている" >&2
  done
done

# 手置きのスキル (synced は claude.ai からの同期なので除く)。
for d in "$HOME"/.claude/skills/*; do
  [ -e "$d" ] || [ -L "$d" ] || continue
  [ "$(basename "$d")" = synced ] || warn "$d: 手置きのスキル。目録に載せて配り、ここからは消す"
done

[ "$err" = 0 ] && echo "skills:check: 目録と repo は合っている"
exit "$err"
