# セッション PATH (旧 home-manager sessionPath 相当)。
# fish をログインシェルにすると zsh の PATH を継承しないため、files/zshenv と揃える。
# 10-mise.fish より先に読み込み、mise の activate が tool の path をこれらより前に置けるようにする。
fish_add_path -g "$HOME/.local/bin" "$HOME/.cargo/bin" "$HOME/.go/bin"

# pnpm のグローバル bin (pnpm 本体は mise 管理)。
if test (uname) = Darwin
    set -gx PNPM_HOME "$HOME/Library/pnpm"
    fish_add_path -g "$PNPM_HOME/bin"
end

# OrbStack の CLI 統合 (インストーラが置くファイルがあるときだけ)。
if test -f "$HOME/.orbstack/shell/init2.fish"
    source "$HOME/.orbstack/shell/init2.fish"
end
# kubectl・orbctl・docker の補完は OrbStack.app が自分の版に合わせて持っているので、そこから読む。
# repo の completions に写したりリンクしたりしない (アプリの更新で消え、OCI では切れたリンクになる)。
set -l orb_completions /Applications/OrbStack.app/Contents/Resources/completions/fish
if test -d $orb_completions
    set -a fish_complete_path $orb_completions
end
