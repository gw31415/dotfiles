# `tool init fish | source` 形式の初期化を、ツールの実体より新しいキャッシュから読む。
# 毎回プロセスを起こさない (fzf・pay-respects・pez・mise で 1 回あたり 25〜110 ms)。
# ツールを更新すると実体の mtime が新しくなり、次のシェルで作り直す。
#   __dotfiles_source_init <名前> <コマンド...>
function __dotfiles_source_init -a name
    set -l bin (command -s $argv[2]); or return
    set bin (path resolve $bin)
    set -l cache ~/.cache/fish/init/$name.fish
    if not test "$cache" -nt "$bin"
        mkdir -p ~/.cache/fish/init
        $argv[2..] >$cache.$fish_pid; and command mv -f $cache.$fish_pid $cache
        or begin
            command rm -f $cache.$fish_pid
            return 1
        end
    end
    source $cache
end
