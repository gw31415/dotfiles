set -g fish_greeting
bind \ea __fishify_replace_buffer

# 配色。dotfiles.theme は端末の背景 (light / dark) に合わせて fish が切り替える。
# universal 変数に残った旧配色より優先させるため、毎回 global に選び直す。
status is-interactive; and fish_config theme choose dotfiles
