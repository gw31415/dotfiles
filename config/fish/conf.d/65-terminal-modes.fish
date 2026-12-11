# Attach the terminal-mode reset handler (_reset_terminal_modes, defined in
# config/fish_functions/). `functions --query` loads the autoloaded file,
# which registers its --on-event fish_prompt handler; without this the
# handler is never attached (same pattern as sponge's conf.d).
if status is-interactive
    functions --query _reset_terminal_modes
end
