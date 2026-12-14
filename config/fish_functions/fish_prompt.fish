# 色は config/fish/themes/dotfiles.theme の fish_color_prompt_* (light / dark で切り替わる)。
function __fish_prompt_face
    echo -ns (set_color normal) (set_color $fish_color_prompt_yellow) "("
    if test $argv[1] -eq 0
        echo -ns (set_color --bold $fish_color_prompt_green) " 'u'"
    else
        echo -ns (set_color --bold $fish_color_prompt_red) "´-_-"
    end
    echo -ns (set_color normal) (set_color $fish_color_prompt_yellow) ")" (set_color $fish_color_prompt_aqua) " =3"
    echo -ns (set_color normal)
end

# git の状態は `git status --porcelain=v2 --branch --show-stash` 1 回と `rev-parse --git-dir` 1 回で読む。
function __fish_prompt_simplegit
    set -l lines (command git status --porcelain=v2 --branch --show-stash 2>/dev/null)
    or return

    set -l oid
    set -l branch
    set -l has_upstream 0
    set -l ahead 0
    set -l behind 0
    set -l stash ""
    set -l staged ""
    set -l modified ""
    set -l untracked ""
    set -l conflicted ""

    for line in $lines
        # `?` は case のパターンではワイルドカードになる (qmark-noglob の設定しだい) ので、先に文字で比べる。
        if test (string sub -l 2 -- $line) = "? "
            set untracked "?"
            continue
        end
        switch $line
            case '# branch.oid *'
                set oid (string sub -s 14 -l 7 -- $line)
            case '# branch.head *'
                set branch (string sub -s 15 -- $line)
            case '# branch.ab *'
                # upstream があっても消えていれば branch.ab は出ない。そのときも !up にする
                set has_upstream 1
                set -l ab (string split ' ' -- $line)
                set ahead (string sub -s 2 -- $ab[3])
                set behind (string sub -s 2 -- $ab[4])
            case '# stash *'
                set stash S
            case 'u *'
                set conflicted "!"
            case '1 *' '2 *'
                set -l x (string sub -s 3 -l 1 -- $line)
                set -l y (string sub -s 4 -l 1 -- $line)
                test "$x" != .; and set staged "+"
                test "$y" != .; and set modified "~"
        end
    end

    set -l icon "✓"
    set -l head $branch
    set -l color $fish_color_prompt_green
    if test "$branch" = "(detached)"
        set icon "@"
        set head $oid
        set color $fish_color_prompt_muted
    end

    # merge・rebase などの途中
    set -l gitdir (command git rev-parse --git-dir 2>/dev/null)
    if test -f "$gitdir/MERGE_HEAD"
        set icon "!"
        set color $fish_color_prompt_red
    else if test -d "$gitdir/rebase-merge" -o -d "$gitdir/rebase-apply"
        set icon "↻"
        set color $fish_color_prompt_orange
    else if test -f "$gitdir/CHERRY_PICK_HEAD"
        set icon "CP"
        set color $fish_color_prompt_orange
    else if test -f "$gitdir/BISECT_LOG"
        set icon "∵"
        set color $fish_color_prompt_purple
    end

    # upstream との差
    set -l upstream ""
    if test $has_upstream -eq 0
        set upstream "!up"
        set color $fish_color_prompt_red
    else if test "$ahead" -gt 0 -a "$behind" -gt 0
        set upstream "⇅"
        set color $fish_color_prompt_purple
    else if test "$ahead" -gt 0
        set upstream "↑$ahead"
        set color $fish_color_prompt_yellow
    else if test "$behind" -gt 0
        set upstream "↓$behind"
        set color $fish_color_prompt_blue
    end

    echo -n (set_color $color)
    echo -ns $icon $head " " (set_color normal) $upstream " " $staged $modified $untracked $conflicted $stash
end

function __fish_prompt_pwd_shorten_component -a component dir_length
    if test -z "$component"
        return
    end

    if test "$dir_length" -eq 0
        echo -n $component
        return
    end

    if test (string sub -s 1 -l 1 -- $component) = "."
        echo -n "."
        echo -n (string sub -s 2 -l $dir_length -- $component)
    else
        echo -n (string sub -s 1 -l $dir_length -- $component)
    end
end

function __fish_prompt_project_root -a dir max_depth
    set -l current $dir
    set -l depth 0

    while test $depth -le $max_depth
        set depth (math $depth + 1)
        if test -d "$current/.git" -o -f "$current/.git" \
                -o -d "$current/.jj" \
                -o -d "$current/.hg" \
                -o -f "$current/flake.nix" \
                -o -f "$current/package.json" \
                -o -f "$current/Cargo.toml" \
                -o -f "$current/pyproject.toml" \
                -o -f "$current/go.mod" \
                -o -f "$current/deno.json" \
                -o -f "$current/mix.exs" \
                -o -f "$current/Gemfile"
            echo $current
            return 0
        end

        set -l parent (path dirname -- $current)
        test "$parent" = "$current"
        and break

        set current $parent
    end

    return 1
end

# プロジェクトルートを反転表示する prompt_pwd
function __fish_prompt_pwd
    set -l options h/help d/dir-length= D/full-length-dirs=
    argparse -n __fish_prompt_pwd $options -- $argv
    or return

    if set -q _flag_help
        __fish_print_help prompt_pwd
        return 0
    end

    set -q argv[1]
    or set argv $PWD

    set -ql _flag_d
    and set -l fish_prompt_pwd_dir_length $_flag_d

    set -q fish_prompt_pwd_dir_length
    or set -l fish_prompt_pwd_dir_length 1

    set -ql _flag_D
    and set -l fish_prompt_pwd_full_dirs $_flag_D

    set -q fish_prompt_pwd_full_dirs
    or set -l fish_prompt_pwd_full_dirs 1

    for path in $argv
        set -l raw (__fish_unexpand_tilde $path)

        if test "$fish_prompt_pwd_dir_length" -eq 0
            echo -s (set_color --bold $fish_color_prompt_aqua) $raw (set_color normal)
            continue
        end

        set -l parts (string split / -- $raw)
        set -l parts_count (count $parts)
        set -l preserve_from (math $parts_count - $fish_prompt_pwd_full_dirs + 1)

        if test "$fish_prompt_pwd_full_dirs" -eq 0
            set preserve_from (math $parts_count + 1)
        else if test "$preserve_from" -lt 1
            set preserve_from 1
        end

        set -l slash_count (math (count $parts) - 1)
        set -l root (__fish_prompt_project_root $path $slash_count)
        set -l root_part_count 0

        if test -n "$root"
            set -l root_raw (__fish_unexpand_tilde $root)
            set -l root_regex (string escape --style=regex -- $root_raw)
            if test "$root_raw" = "$raw"; or string match -q --regex -- "^$root_regex/" $raw
                set root_part_count (count (string split / -- $root_raw))
            end
        end

        echo -n (set_color --bold $fish_color_prompt_aqua)

        set -l i 0
        while test $i -lt $parts_count
            set i (math $i + 1)
            if test $i -eq $root_part_count
                echo -n (set_color normal)(set_color --bold --reverse $fish_color_prompt_aqua)
            end

            if test $i -ge $preserve_from
                echo -n $parts[$i]
            else
                __fish_prompt_pwd_shorten_component $parts[$i] $fish_prompt_pwd_dir_length
            end

            if test $i -eq $root_part_count
                echo -n (set_color normal)(set_color --bold $fish_color_prompt_aqua)
            end

            if test $i -lt $parts_count
                echo -n /
            end
        end

        echo (set_color normal)
    end
end

function fish_prompt
    set -l last_status $pipestatus

    # プロンプトの構築
    echo -s (__fish_prompt_pwd --full-length-dirs 2) " " (__fish_prompt_simplegit)
    echo -s (__fish_prompt_face $last_status) " "
end
