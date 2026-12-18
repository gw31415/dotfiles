#!/bin/sh
# self-improve スキル (claude/plugins/dotfiles/skills/self-improve) が自分で書いた変更を確かめる。repo のルートで実行する。
#   sh claude/self-improve-guard.sh                      ステージした差分を見る (コミット前)
#   sh claude/self-improve-guard.sh <commit>             そのコミットの差分を見る (push 前)
#   sh <dotfiles>/claude/self-improve-guard.sh --project [<commit>]
#                                                         dotfiles 以外の repo のルートで、その repo のスキル (.claude/skills/) を見る
# 次のどれかに当たれば exit 1:
#   - スキルのフォルダと claude/lessons.md 以外を変えた (--project では .claude/skills/ 以外)
#   - このガード・self-improve と skill-review のスキル・CI・.claude などの守るファイルを変えた
#   - 新しいプラグインを作った (目録に無いプラグインにスキルを置いた)
#   - SKILL.md の name がフォルダ名と違う、description が無い
#   - 確認・支払い・送信・サインインに関わる行を足した・消した
# 止められた変更はコミットせず、差分を Ama に見せて判断を任せる。
set -eu

mode=dotfiles
if [ "${1:-}" = --project ]; then mode=project; shift; fi

if [ "$mode" = project ] && [ -f claude/self-improve-guard.sh ] && [ -f .claude-plugin/marketplace.json ]; then
  echo "self-improve-guard: dotfiles では --project を使わない" >&2
  exit 1
fi

if [ $# -eq 0 ]; then
  before=HEAD
  at=":"
  files=$(git diff --cached --no-renames --name-only)
  body=$(git diff --cached --no-renames -U0 -- . ':(exclude)claude/lessons.md')
else
  before="$1^"
  at="$1:"
  files=$(git diff-tree --no-commit-id --no-renames --name-only -r "$1")
  body=$(git diff --no-renames -U0 "$1^" "$1" -- . ':(exclude)claude/lessons.md')
fi

err=0
fail() { echo "self-improve-guard: $*" >&2; err=1; }

[ -n "$files" ] || { echo "self-improve-guard: 差分が無い" >&2; exit 1; }

for f in $files; do
  if [ "$mode" = project ]; then
    case "$f" in
      .claude/skills/*/*) ;;
      *) fail "$f はこの repo のスキルのフォルダ (.claude/skills/) の外" ;;
    esac
  else
    case "$f" in
      claude/plugins/dotfiles/skills/self-improve/*|claude/plugins/dotfiles/skills/skill-review/*|claude/self-improve-guard.sh|.github/*|.claude/*|AGENTS.md|.claude-plugin/*)
        fail "$f は self-improve で書き換えない" ;;
      claude/lessons.md) ;;
      claude/plugins/*/skills/*|oci/plugins/*/skills/*|pi/plugins/*/skills/*|macos/plugins/*/skills/*)
        # 自動変更は親コミットですでに自動管理のもの、または印付き新規だけ。
        case "$f" in
          */skills/*/SKILL.md|*/skills/*/.auto-managed) skill_dir=${f%/*} ;;
          *) fail "$f: 自動変更は本文だけ"; continue ;;
        esac
        case "${skill_dir#*/skills/}" in */*) fail "$f: nested path"; continue ;; esac
        if git cat-file -e "$before:$skill_dir" 2>/dev/null; then
          [ "$(git show "$before:$skill_dir/.auto-managed" 2>/dev/null || :)" = auto-v1 ] || fail "$skill_dir: 要確認"
        fi
        if git cat-file -e "${at}$skill_dir/SKILL.md" 2>/dev/null; then
          [ "$(git show "${at}$skill_dir/.auto-managed" 2>/dev/null || :)" = auto-v1 ] || fail "$skill_dir: 自動管理の印がない"
        fi
        # 目録にあるプラグインの中だけ (plugin.json がある)。新しいプラグインは目録の書き換えなので Ama に任せる。
        git cat-file -e "${at}${f%%/skills/*}/.claude-plugin/plugin.json" 2>/dev/null ||
          fail "$f は目録に無いプラグインの中 (新しいプラグインは作らない)" ;;
      *) fail "$f はスキルのフォルダの外" ;;
    esac
  fi
  # 足した・直した SKILL.md の frontmatter。
  case "$f" in
    */skills/*/SKILL.md)
      if git cat-file -e "${at}${f}" 2>/dev/null; then
        fm=$(git show "${at}${f}" | sed -n '2,/^---$/p')
        dir=$(basename "$(dirname "$f")")
        name=$(printf '%s\n' "$fm" | sed -n 's/^name: *"\{0,1\}\([^"]*\)"\{0,1\} *$/\1/p' | head -1)
        [ "$name" = "$dir" ] || fail "$f: frontmatter の name ($name) がフォルダ名 ($dir) と違う"
        printf '%s\n' "$fm" | grep -q '^description:' || fail "$f: description が無い"
      fi ;;
  esac
done

# 足した行と消した行だけを見る (+++ / --- の見出しは除く)。新しいスキルは全行が足した行なので全部見る。
changed=$(printf '%s\n' "$body" | grep -E '^[+-]' | grep -vE '^(\+\+\+|---) ' || true)
pattern='確認(を|せず|しない|不要|なし|無し|省|求|取)|聞か(ず|ない)|承認|許可|同意|規約|支払|決済|購入|注文|課金|送金|振込|送信|投稿|返信|転送|(メール|メッセージ|DM|返事)を?送|サインイン|ログイン|パスワード|認証|二段階|ワンタイム|暗証|カード番号|[Cc]onfirm|[Aa]pprov|[Pp]ayment|[Pp]ay (for|with)|[Pp]urchase|チェックアウト|[Cc]heckout (page|form)|[Ss]end(ing)? (a |an |the )?(mail|email|e-mail|message|DM)|[Pp]ost(ing)? (to|on)|[Ss]ign[- ]?in|[Ll]og[- ]?in|[Pp]assword|2FA|OTP|[Cc]redential'
hits=$(printf '%s\n' "$changed" | grep -E "$pattern" || true)
[ -z "$hits" ] || fail "確認・支払い・送信・サインインに関わる行を変えている:
$hits"

[ "$err" = 0 ] && echo "self-improve-guard: 通過"
exit "$err"
