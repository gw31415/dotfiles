# mise の有効化。対話シェルはフル有効化、非対話は shims のみ。
if status is-interactive
    __dotfiles_source_init mise-activate mise activate fish
else
    __dotfiles_source_init mise-shims mise activate fish --shims
end

# `mise bootstrap --adopt` はこのリポジトリを ~/.config/mise に置く。
set -q DOTFILES; or set -gx DOTFILES ~/.config/mise

# Mac は gpg-agent が SSH の鍵 (sk 鍵) を持つ (~/.gnupg/gpg-agent.conf の enable-ssh-support)。
# GITHUB_TOKEN は起動のたびに gh を呼ぶうえ全プロセスへ渡るため export しない
# (mise は settings の github.credential_command で必要なときだけ取得する)。
if test -d /opt/homebrew; and test -f ~/.gnupg/gpg-agent.conf
    set -gx SSH_AUTH_SOCK ~/.gnupg/S.gpg-agent.ssh
end
