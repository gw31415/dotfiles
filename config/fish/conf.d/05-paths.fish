# セッション PATH。fish をログインシェルにすると zsh の PATH を継承しないため、files/zshenv と揃える。
# 10-mise.fish より先に読み込み、mise の activate が tool の path をこれらより前に置けるようにする。
fish_add_path -g "$HOME/.local/bin" "$HOME/.cargo/bin" "$HOME/.go/bin"

# pnpm のグローバル bin (pnpm 本体は mise 管理)。Mac だけ。
if test -d /opt/homebrew
    set -gx PNPM_HOME "$HOME/Library/pnpm"
    fish_add_path -g "$PNPM_HOME/bin"
end

# OrbStack の CLI 統合 (インストーラが置くファイルがあるときだけ)。
if test -f "$HOME/.orbstack/shell/init2.fish"
    source "$HOME/.orbstack/shell/init2.fish"
end
# kubectl・orbctl・docker の補完は OrbStack.app が自分の版に合わせて持っているので、そこから読む。
set -l orb_completions /Applications/OrbStack.app/Contents/Resources/completions/fish
if test -d $orb_completions
    set -a fish_complete_path $orb_completions
end

if not set -q AGENT_SCRATCH
    if set -q CODEX_THREAD_ID; or set -q CODEX_SHELL; or set -q CLAUDECODE; or set -q OPENCODE; or set -q REX_SESSION_ID
        set -l scratch ("$HOME/.config/mise/files/agent-space" lease $fish_pid)
        if test -d "$scratch"
            set -gx TMPDIR "$scratch"
            set -gx TMP "$scratch"
            set -gx TEMP "$scratch"
            set -gx AGENT_SCRATCH "$scratch"
            test (uname) != Darwin; or set -gx PATH "$HOME/.config/mise/files/agent-bin" $PATH
        end
    end
end
