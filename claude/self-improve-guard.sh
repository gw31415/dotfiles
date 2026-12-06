#!/bin/sh
# self-improve スキル (claude/plugins/dotfiles/skills/self-improve) が自分で書いた変更を確かめる。repo のルートで実行する。
#   sh claude/self-improve-guard.sh            ステージした差分を見る (コミット前)
#   sh claude/self-improve-guard.sh <commit>   そのコミットの差分を見る (CI)
# 次のどれかに当たれば exit 1:
#   - スキルのフォルダと claude/lessons.md 以外を変えた
#   - このガード・self-improve スキル・CI・.claude などの守るファイルを変えた
#   - 確認・支払い・送信・サインインに関わる行を足した・消した
# 止められた変更はコミットせず、差分を Ama に見せて判断を任せる。
set -eu

if [ $# -eq 0 ]; then
  files=$(git diff --cached --no-renames --name-only)
  body=$(git diff --cached --no-renames -U0 -- . ':(exclude)claude/lessons.md')
else
  files=$(git diff-tree --no-commit-id --no-renames --name-only -r "$1")
  body=$(git diff --no-renames -U0 "$1^" "$1" -- . ':(exclude)claude/lessons.md')
fi

err=0
fail() { echo "self-improve-guard: $*" >&2; err=1; }

[ -n "$files" ] || { echo "self-improve-guard: 差分が無い" >&2; exit 1; }

for f in $files; do
  case "$f" in
    claude/plugins/dotfiles/skills/self-improve/*|claude/self-improve-guard.sh|.github/*|.claude/*|AGENTS.md|.claude-plugin/*)
      fail "$f は self-improve で書き換えない" ;;
    claude/lessons.md) ;;
    claude/plugins/*/skills/*|oci/plugins/*/skills/*|pi/plugins/*/skills/*|macos/plugins/*/skills/*) ;;
    *) fail "$f はスキルのフォルダの外" ;;
  esac
done

# 足した行と消した行だけを見る (+++ / --- の見出しは除く)。
changed=$(printf '%s\n' "$body" | grep -E '^[+-]' | grep -vE '^(\+\+\+|---) ' || true)
pattern='確認(を|せず|しない|不要|なし|無し|省|求|取)|聞か(ず|ない)|承認|許可|同意|規約|支払|決済|購入|注文|課金|送金|振込|送信|投稿|返信|転送|(メール|メッセージ|DM|返事)を?送|サインイン|ログイン|パスワード|認証|二段階|ワンタイム|暗証|カード番号|[Cc]onfirm|[Aa]pprov|[Pp]ayment|[Pp]ay (for|with)|[Pp]urchase|チェックアウト|[Cc]heckout (page|form)|[Ss]end(ing)? (a |an |the )?(mail|email|e-mail|message|DM)|[Pp]ost(ing)? (to|on)|[Ss]ign[- ]?in|[Ll]og[- ]?in|[Pp]assword|2FA|OTP|[Cc]redential'
hits=$(printf '%s\n' "$changed" | grep -E "$pattern" || true)
[ -z "$hits" ] || fail "確認・支払い・送信・サインインに関わる行を変えている:
$hits"

[ "$err" = 0 ] && echo "self-improve-guard: 通過"
exit "$err"
