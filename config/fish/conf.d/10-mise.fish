# PATH などを出力に含むので、shims だけのときも毎回作る。
if status is-interactive
    mise activate fish | source
else
    mise activate fish --shims | source
end

# `mise bootstrap --adopt` はこのリポジトリを ~/.config/mise に置く。
set -q DOTFILES; or set -gx DOTFILES ~/.config/mise

# Mac は gpg-agent が SSH の鍵 (sk 鍵) を持つ (~/.gnupg/gpg-agent.conf の enable-ssh-support)。
# GITHUB_TOKEN は起動のたびに gh を呼ぶうえ全プロセスへ渡るため export しない
# (mise は settings の github.credential_command で必要なときだけ取得する)。
if test -d /opt/homebrew; and test -f ~/.gnupg/gpg-agent.conf
    set -gx SSH_AUTH_SOCK ~/.gnupg/S.gpg-agent.ssh
end
# CLI の本体にも専用領域を渡す。呼出先は引き続き PATH で解決する。
for client in codex claude opencode pi
    if not functions -q $client; and command -q $client
        function $client --inherit-variable client
            if set -q AGENT_SCRATCH
                command $client $argv
            else
                "$HOME/.config/mise/files/agent-space" exec $client $argv
            end
        end
    end
end
