-- :Git は lua/gitterm.lua (浮動ウィンドウの端末で非対話の git)。gin.vim の :Gin を置き換えていたもので、
-- gin.vim を外したので :Git に改名した (2026-12-07 Ama)。
local gitterm = require 'gitterm'

-- commit はメッセージを書くので、エディタを今の Neovim の下の分割で開く。
-- 保存して閉じるとコミットし、保存せず閉じると取りやめる。
gitterm.subcommands.commit = { editor = true }

gitterm.create_command('Git')

vim.keymap.set('n', '<c-g>c', '<cmd>Git commit<cr>', { silent = true })
vim.keymap.set('n', '<c-g>C', '<cmd>Git commit --amend<cr>', { silent = true })
