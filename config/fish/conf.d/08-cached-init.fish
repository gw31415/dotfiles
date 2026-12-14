# `tool init fish | source` 形式の初期化をキャッシュから読む。
# 毎回ツールを起こさない (fzf・pay-respects・pez で 1 回あたり 25〜110 ms)。
# 実体のパス・mtime・引数が違うシェルが同時に起動しても、互いの初期化コードを読まないようにする。
# ツールの設定を変えて出力が変わるときは ~/.cache/fish/init を消す。
#   __dotfiles_source_init <名前> <コマンド...>
function __dotfiles_source_init -a name
    set -l exe (command -s $argv[2]); or return
    set -l bin (path resolve $exe); or return
    set -l mtime (path mtime $bin); or return
    set -l hash sha256sum
    command -q sha256sum; or set hash shasum -a 256
    set -l digest (string join0 -- $bin $mtime $argv[2..] | command $hash); or return
    set -l prefix ~/.cache/fish/init/$name
    set -l cache $prefix.(string split -f1 ' ' -- $digest).fish
    # 別のシェルが古い分を消しても読めるように、先に開く。開けなければ作り直す。
    if test -f $cache
        begin
            source
            return $status
        end <$cache
    end
    mkdir -p ~/.cache/fish/init; or return
    set -l tmp $cache.$fish_pid
    $exe $argv[3..] >$tmp
    or begin
        command rm -f $tmp
        return 1
    end
    begin
        command mv -f $tmp $cache; or return 1
        for old in $prefix.*.fish
            test "$old" = "$cache"; or command rm -f $old
        end
        source
    end <$tmp
end
