-- :Git は lua/gitterm.lua (浮動ウィンドウの端末で非対話の git)。gin.vim の :Gin を置き換えていたもので、
-- gin.vim を外したので :Git に改名した (2026-12-07 Ama)。
local gitterm = require 'gitterm'

-- commit はメッセージを書くので、エディタを今の Neovim の下の分割で開く。
-- 保存して閉じるとコミットし、保存せず閉じると取りやめる。
gitterm.subcommands.commit = { editor = true }

-- 引数の無い status は、goda-filer の gitstatus: (変更の一覧。書き換えて保存するとステージなど) で開く
-- (2026-12-07 Ama)。-s・--ignored などオプションや大域オプション (-C) が付くときは、git の出力を見たいので
-- 今までどおり浮動ウィンドウで走らせる。
gitterm.subcommands.status = {
    handler = function (args, opts)
        if #args ~= 1 then return false end
        vim.fn['goda_filer#open']('gitstatus:' .. (opts.cwd or gitterm.default_cwd()))
        return true
    end,
}

-- 引数の無い log は goda-filer の gitlog: (コミットの一覧) で開く。<CR> でそのコミットのツリー全体へ、
-- gs で変わったファイルだけと行き来する (2026-12-07 Ama。goda-filer.vim の docs/gitlog.md)。
-- -p・--oneline・パスなど引数が付くときは、git の出力を見たいので浮動ウィンドウで走らせる。
gitterm.subcommands.log = {
    handler = function (args, opts)
        if #args ~= 1 then return false end
        vim.fn['goda_filer#open']('gitlog:' .. (opts.cwd or gitterm.default_cwd()))
        return true
    end,
}

-- show は、引数が無いか、リビジョン1つだけ (オプションでない) なら、そのコミットを goda-filer の
-- gittree: (その版のツリー全体。gs で変わったファイルだけ) で開く。ほかは浮動ウィンドウで走らせる。
gitterm.subcommands.show = {
    handler = function (args, opts)
        local rev = args[2] or 'HEAD'
        if args[1] ~= 'show' or #args > 2 or rev:sub(1, 1) == '-' or rev:find ':' then return false end
        vim.fn['goda_filer#open']('gittree:' .. (opts.cwd or gitterm.default_cwd()) .. ':' .. rev)
        return true
    end,
}

gitterm.create_command('Git')

vim.keymap.set('n', '<c-g>c', '<cmd>Git commit<cr>', { silent = true })
vim.keymap.set('n', '<c-g>C', '<cmd>Git commit --amend<cr>', { silent = true })
-- 窓にはカーソルが移らないので、外から閉じる・入る。入った窓は q で閉じる。
vim.keymap.set('n', '<c-g>q', gitterm.close_all, { desc = ':Git の窓をすべて閉じる' })
vim.keymap.set('n', '<c-g>w', gitterm.focus, { desc = ':Git のいちばん新しい窓に入る' })
