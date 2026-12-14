# mise の brew: パッケージは shim を作らない。非対話 fish でも nixfmt を使えるようにする。
if test -d /home/linuxbrew/.linuxbrew/bin
    fish_add_path -g --path /home/linuxbrew/.linuxbrew/bin
end

# macOS: Homebrew を mise より先に有効化 (mise 本体は brew 導入のため)。
# `brew shellenv` を毎回呼ばず、その出力 (Apple Silicon の /opt/homebrew) を直接書く。
if test -d /opt/homebrew
    set -gx HOMEBREW_PREFIX /opt/homebrew
    set -gx HOMEBREW_CELLAR /opt/homebrew/Cellar
    set -gx HOMEBREW_REPOSITORY /opt/homebrew
    fish_add_path -g --move --path /opt/homebrew/bin /opt/homebrew/sbin
    if test -n "$MANPATH"
        set -gx MANPATH (string replace --regex '^:*(.*?):*$' ':$1' -- "$MANPATH")
    end
    set -q INFOPATH; or set INFOPATH ''
    contains -- /opt/homebrew/share/info $INFOPATH; or set -gx INFOPATH /opt/homebrew/share/info $INFOPATH
    set -p fish_complete_path /opt/homebrew/share/fish/completions /opt/homebrew/share/fish/vendor_completions.d
    # Homebrew の mise が置く vendor_conf.d/mise-activate.fish は、10-mise.fish と重ねて
    # もう一度フルに有効化する (Mac で約 230 ms)。こちらの 10-mise.fish だけを使う。
    set -g MISE_FISH_AUTO_ACTIVATE 0
end
if test -d /Applications/Android\ Studio.app/Contents/jbr/Contents/Home
    set -gx JAVA_HOME /Applications/Android\ Studio.app/Contents/jbr/Contents/Home
end
if test -d "$HOME/Library/Android/sdk/platform-tools"
    fish_add_path -g "$HOME/Library/Android/sdk/platform-tools"
end
