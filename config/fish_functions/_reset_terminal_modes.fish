# After an abnormal SSH/tmux disconnect, the program that was running can
# leave the terminal's mouse tracking / focus reporting modes on, and mouse
# input then lands in the prompt as garbage sequences (e.g. "35;101;83M").
# Reset the terminal modes every time a prompt is shown so the shell
# recovers on its own. Fish counterpart of the zsh precmd hook in files/zshrc.
# The handler is attached at startup by config/fish/conf.d/65-terminal-modes.fish.
function _reset_terminal_modes --on-event fish_prompt --description 'Reset terminal mouse/keyboard modes on prompt'
    if isatty stdout
        printf '\e[?1000l\e[?1002l\e[?1003l\e[?1004l\e[?1006l\e[?1015l\e[?1005l\e[?1l\e[=0u'
    end
end
