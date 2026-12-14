# `tool init fish | source` 形式の初期化をキャッシュから読む。
# 毎回プロセスを起こさない (fzf・pay-respects・pez・mise で 1 回あたり 25〜110 ms)。
# キャッシュの 1 行目にツールの実体のパスと mtime を書き、どちらかが変わったら (更新・入れ直し・戻し) 作り直す。
# ツールの設定 (mise の settings など) を変えて出力が変わるときは ~/.cache/fish/init を消す。
# mtime の前後では比べない (配布物を展開すると mtime はビルドした日になり、新しい版でも古く見えることがある)。
#   __dotfiles_source_init <名前> <コマンド...>
function __dotfiles_source_init -a name
    set -l bin (command -s $argv[2]); or return
    set bin (path resolve $bin)
    set -l key "# $bin "(path mtime $bin)
    set -l cache ~/.cache/fish/init/$name.fish
    set -l head
    test -f $cache; and read head <$cache
    if test "$head" != "$key"
        mkdir -p ~/.cache/fish/init
        begin
            echo $key
            and $argv[2..]
        end >$cache.$fish_pid; and command mv -f $cache.$fish_pid $cache
        or begin
            command rm -f $cache.$fish_pid
            return 1
        end
    end
    source $cache
end
