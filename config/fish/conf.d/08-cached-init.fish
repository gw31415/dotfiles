# 実体のパス・mtime・引数が違うシェルが同時に起動しても、互いの初期化コードを読まないようにする。
# 短いキーは外部コマンドを起こさずに作る (sha256sum などを呼ぶと 1 回 5 ms ほどかかる)。
function __dotfiles_init_path -a name exe
    set -l bin (path resolve $exe); or return 1
    # shim の mtime はツールを更新しても変わらない。
    test (path basename "$bin") = mise; and return 1
    set -l mtime (path mtime $bin); or return 1
    set -l raw (string join ' ' -- $bin $mtime $argv[3..])
    set -l key (string escape --style=var -- "$raw")
    # ファイル名の上限 (255 バイト) を越えそうなときだけ、パスの先頭も含めてハッシュにする。
    if test (string length -- "$key") -gt 180
        set -l hash sha256sum
        if not command -q sha256sum
            set hash shasum -a 256
        end
        set -l sum (printf %s "$raw" | command $hash); or return 1
        set key (string match -r '^[0-9a-f]{64}' -- "$sum"); or return 1
    end
    echo ~/.cache/fish/init/$name.$key.fish
end

# `tool init fish | source` 形式の初期化をキャッシュから読む。
# 毎回ツールを起こさない (fzf・pay-respects・pez で 1 回あたり 25〜110 ms)。
# ツールの設定を変えて出力が変わるときは ~/.cache/fish/init を消す。
#   __dotfiles_source_init <名前> <コマンド...>
function __dotfiles_source_init -a name
    set -l exe (command -s $argv[2]); or return
    set -l cache (__dotfiles_init_path $name $exe $argv[2..])
    if test $status -eq 0
        # 別のシェルが消しても読めるように先に開く。30 日より古いものは作り直す時に消す (使っていても 1 回作り直すだけ)。
        if test -f "$cache"
            begin
                source
                return $status
            end <"$cache"
        end
        set -l dir ~/.cache/fish/init
        if command mkdir -p $dir; and set -l tmp (command mktemp "$cache.XXXXXXXX")
            if $exe $argv[3..] >$tmp
                begin
                    # 配置できなくても、開いた分で初期化する。
                    if command mv -f $tmp "$cache"
                        command find $dir -type f -name '*.fish' -mmin +43200 -delete
                    else
                        command rm -f $tmp
                    end
                    source
                    return $status
                end <$tmp
            else
                set -l code $status
                command rm -f $tmp
                return $code
            end
        end
    end
    $exe $argv[3..] | source
end
