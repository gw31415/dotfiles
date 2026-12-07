-- :Gin を gin.vim から取り上げ、lua/gitterm.lua (浮動ウィンドウの端末で非対話の git) にする。
-- gin.vim の plugin/ より後に読まれるよう after/plugin に置く。gin.vim を外してもこのまま動く。
local gitterm = require 'gitterm'

-- commit はメッセージを書くので、エディタを今の Neovim の下の分割で開く。
-- 保存して閉じるとコミットし、保存せず閉じると取りやめる。
gitterm.subcommands.commit = { editor = true }

gitterm.create_command('Gin')

vim.keymap.set('n', '<c-g>c', '<cmd>Gin commit<cr>', { silent = true })
vim.keymap.set('n', '<c-g>C', '<cmd>Gin commit --amend<cr>', { silent = true })
