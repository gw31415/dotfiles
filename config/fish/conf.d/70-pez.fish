# pez (fish plugin manager)。`pez install` などのあとに plugin の conf.d のイベントを出す関数を定義する。
# plugin 一覧は pez.toml、固定版は pez-lock.toml で管理。
status is-interactive; and __dotfiles_source_init pez pez activate fish
