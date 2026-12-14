#!/bin/sh
# Read an integrator-pinned local claim; never create or dispatch an agent.
set -eu

fail() { printf 'research-dispatch: %s\n' "$1" >&2; exit 2; }
case "$#" in 4|5) ;; *) fail 'usage: research-dispatch.sh research|implement WORKTREE CLAIM_SHA CLAIM_ID [COORDINATOR]';; esac
phase=$1 worktree=$2 claim_sha=$3 id=$4
coordinator=${5-$worktree}
case "$phase" in research|implement) ;; *) fail 'unknown phase';; esac
case "$id" in ''|-*|*[!a-z0-9-]*) fail 'invalid claim id';; esac
[ "${#id}" -le 64 ] || fail 'invalid claim id'
[ -z "${GIT_DIR-}${GIT_WORK_TREE-}${GIT_INDEX_FILE-}${GIT_COMMON_DIR-}${GIT_OBJECT_DIRECTORY-}${GIT_ALTERNATE_OBJECT_DIRECTORIES-}${GIT_NAMESPACE-}${GIT_CONFIG-}${GIT_ATTR_SOURCE-}" ] ||
    fail 'Git repository overrides do not identify the assigned worktree'

export LC_ALL=C GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=
git_read() { git --no-pager --no-replace-objects -c core.fsmonitor=false "$@" 2>/dev/null; }
code_git() { git_read -C "$worktree" "$@"; }
coord_git() { git_read -C "$coordinator" "$@"; }
check_root() {
    [ -n "$1" ] && root=$(git_read -C "$1" rev-parse --show-toplevel) &&
        absolute=$(CDPATH= cd -- "$1" 2>/dev/null && pwd -P) && [ "$absolute" = "$root" ] ||
        fail "$2 must identify a checkout root"
}
exact_commit() {
    case "$1" in ''|*[!0-9a-f]*) return 1;; esac
    case "${#1}" in 40|64) ;; *) return 1;; esac
    [ "$(coord_git rev-parse --verify --end-of-options "$1^{commit}")" = "$1" ]
}
read_blob() {
    entry=$(coord_git ls-tree --full-tree "$1" -- "$2") || return 1
    case "$entry" in '100644 blob '*) ;; *) return 1;; esac
    size=$(coord_git cat-file -s "$1:$2") || return 1
    [ "$size" -gt 0 ] && [ "$size" -le 65536 ] || return 1
    # The sentinel keeps trailing newlines for the byte-count check, including NUL rejection.
    content=$(coord_git cat-file blob "$1:$2" && printf '.') || return 1
    [ "$(( ${#content} - 1 ))" -eq "$size" ] || return 1
    printf '%s' "${content%.}"
}
field() {
    printf '%s\n' "$1" | awk -v wanted="$2" '
        /^$/ { exit }
        $0 !~ /^[a-z_]+ = [^[:space:]]/ { bad = 1; next }
        {
            split_at = index($0, " = ")
            key = substr($0, 1, split_at - 1)
            if (key in fields) bad = 1
            fields[key] = substr($0, split_at + 3)
        }
        END { if (bad || !(wanted in fields)) exit 1; print fields[wanted] }
    '
}
match_field() { [ "$(field "$1" "$2")" = "$3" ] || fail "missing or mismatched $2"; }
valid_stamp() {
    printf '%s\n' "$1" | awk '
        /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z$/ {
            split($0, t, "[-T:Z]")
            y = t[1] + 0; m = t[2] + 0; d = t[3] + 0
            limit = m == 2 ? 28 + (y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)) : 30 + ((m + (m > 7)) % 2)
            valid = y > 0 && m >= 1 && m <= 12 && d >= 1 && d <= limit && t[4] < 24 && t[5] < 60 && t[6] < 60
        }
        END { exit !valid }
    '
}

skill=claude/plugins/dev/skills/research-before-implementation
claim_path=claims/$id.md
record_path=claims/$id.research.md
check_root "$worktree" WORKTREE
check_root "$coordinator" COORDINATOR
exact_commit "$claim_sha" || fail 'CLAIM_SHA must be a complete, local commit id'
claim=$(read_blob "$claim_sha" "$claim_path") || fail 'committed claim text unavailable'
match_field "$claim" schema 1
match_field "$claim" id "$id"
match_field "$claim" state claimed
match_field "$claim" skills_path "$skill"
base=$(code_git rev-parse --verify 'HEAD^{commit}') || fail 'worktree has no code HEAD'
branch=$(code_git symbolic-ref --quiet --short HEAD) || fail 'worktree has no assigned branch'
match_field "$claim" base "$base"
match_field "$claim" branch "$branch"
skills_sha=$(field "$claim" skills_base) && exact_commit "$skills_sha" || fail 'skills_base must be a complete, local commit id'
manifest=$(read_blob "$skills_sha" "$skill/SKILL.md") || fail 'pinned skill body unavailable'
printf '%s\n' "$manifest" | grep -Fxq 'name: research-before-implementation' || fail 'wrong pinned skill'
read_blob "$skills_sha" "$skill/references/record.md" >/dev/null || fail 'pinned mandatory reference unavailable'

flags=$(code_git ls-files -v --stage) || fail 'could not inspect index'
if printf '%s\n' "$flags" | grep -q '^[a-zS] '; then fail 'index hides tracked paths'; fi
if printf '%s\n' "$flags" | grep -q '^. 160000 '; then fail 'submodule worktrees are not supported'; fi
# status's submodule exclusion also hides staged gitlink removal, so check the committed tree too.
tree=$(code_git ls-tree -r --full-tree "$base") || fail 'could not inspect the base tree'
if printf '%s\n' "$tree" | grep -q '^160000 commit '; then fail 'submodule worktrees are not supported'; fi
# status may run a clean/process filter. Inspect effective attributes before it, including uncommitted files.
if code_git config --get-regexp '^filter\..*\.(clean|process)$' >/dev/null; then
    paths=$(code_git -c core.quotePath=true ls-files) || fail 'could not list tracked paths'
    if [ -n "$paths" ]; then
        attrs=$(printf '%s\n' "$paths" | code_git check-attr --all --stdin) ||
            fail 'could not inspect worktree attributes'
        if printf '%s\n' "$attrs" | grep -q ': filter: '; then fail 'tracked paths use a Git filter'; fi
    fi
else
    [ "$?" -eq 1 ] || fail 'could not inspect Git filter configuration'
fi
status=$(code_git status --porcelain=v1 --untracked-files=all --ignore-submodules=all) ||
    fail 'could not inspect worktree'
[ -z "$status" ] || fail 'assigned worktree must be clean'

if [ "$phase" = implement ]; then
    match_field "$claim" research ready
    match_field "$claim" research_record "$record_path"
    record=$(read_blob "$claim_sha" "$record_path") || fail 'committed research record unavailable'
    match_field "$record" schema 1
    match_field "$record" id "$id"
    match_field "$record" base "$base"
    match_field "$record" skills_base "$skills_sha"
    match_field "$record" skills_path "$skill"
    stamp=$(field "$record" recorded_at) && valid_stamp "$stamp" || fail 'missing or invalid recorded_at (UTC)'
    printf '%s\n' "$record" | awk '/^$/ { body = 1 } body && /[^[:space:]]/ { text = 1 } END { exit !text }' ||
        fail 'research record has no evidence body'
fi

printf 'phase: %s\ncode-base: %s\nclaim: %s:%s\n' "$phase" "$base" "$claim_sha" "$claim_path"
printf 'skill: dev:research-before-implementation\nskill-body: %s:%s/SKILL.md\nrequired-reference: %s:%s/references/record.md\n' \
    "$skills_sha" "$skill" "$skills_sha" "$skill"
printf '%s\n' '統合担当が指定した Git で claim・指定版のスキル本文と必須参照を開き、このスキルを明示して使う。コードは割り当て worktree でだけ照合する。'
if [ "$phase" = research ]; then
    printf '%s\n' '調査のみ。ソース・設定・テストを編集せず、着手前の根拠と合格条件を統合担当に返す。'
else
    printf 'research-record: %s:%s\nrecorded-at: %s\n' "$claim_sha" "$record_path" "$stamp"
    printf '%s\n' 'claim の範囲と着手前記録を自分で照合する。版・範囲・根拠が一致する場合に限り、割り当て先で実装する。'
fi
