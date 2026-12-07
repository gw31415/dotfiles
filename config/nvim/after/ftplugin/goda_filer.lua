-- goda-filer.vim のバッファの割り当て (fyler の設定から移したもの)。
-- goda-filer の既定 (ftplugin/goda_filer.vim) の -・za・zc・zM・gx・<C-l> はそのまま使い、<CR> は置き換える。
-- 浮動ウィンドウ (<c-n>。lua/filer_float.lua) での開き方もここで決める。
-- ディレクトリへの移動は <CR>、開閉は z 系で分ける (2026-12-07 Ama)。
local float = require 'filer_float'

-- goda-filer は1段を空白2つで書く。>>・<< で1段ずつ動かし、indent-blankline (tweaks.toml) の
-- ガイドを段に合わせる (fyler の indent_guides の代わり)。
vim.bo.shiftwidth = 2
vim.bo.expandtab = true

-- 折りたたみは使わない (z 系は開閉に使う)。nvim-ufo は ui.toml で goda_filer を外してある。
-- 折りたたみ (とサイン列) の設定はウィンドウのものなので、このバッファを出すウィンドウごとに切る。
local function no_fold()
    vim.opt_local.foldenable = false
    vim.opt_local.foldcolumn = '0'
    -- goda-filer-git-status.vim のサイン (ステージと作業ツリーの2列)。問題のサインが重なれば3列に
    vim.opt_local.signcolumn = 'auto:2-3'
end
no_fold()
vim.api.nvim_create_autocmd('BufWinEnter', {
    group = vim.api.nvim_create_augroup('goda_filer_no_fold_' .. vim.api.nvim_get_current_buf(), {}),
    buffer = vim.api.nvim_get_current_buf(),
    callback = no_fold,
})

local function map(lhs, rhs, desc)
    vim.keymap.set('n', lhs, rhs, { buffer = true, nowait = true, desc = desc })
end

-- ディレクトリへ移動 / ファイルを開く。浮動ウィンドウのファイルは閉じてから元のウィンドウで開く
map('<CR>', float.select, 'goda-filer: 移動・開く')
map('gf', float.select, 'goda-filer: 移動・開く')
-- カーソルのディレクトリを開く (閉じていれば)。za・zc・zM は goda-filer の既定
map('zo', function ()
    local e = require 'goda_filer'.entry()
    if not (e and e.dir) then return end
    local view = require 'goda_filer.view'
    local lnum = vim.api.nvim_win_get_cursor(0)[1]
    local here = view.parse(vim.api.nvim_get_current_line())
    local next = vim.api.nvim_buf_get_lines(0, lnum, lnum + 1, false)[1]
    if not (next and vim.trim(next) ~= '' and view.parse(next).indent > here.indent) then
        require 'goda_filer'.run 'toggle'
    end
end, 'goda-filer: ディレクトリを開く')
-- カーソルのディレクトリへ移動
map('cx', '<Plug>(goda-filer-enter)', 'goda-filer: ディレクトリへ移動')
-- 隠しファイルの表示の切り替え
map('g.', '<Plug>(goda-filer-toggle-hidden)', 'goda-filer: 隠しファイル')
-- 作業ディレクトリへ移動
map('=', function () require 'goda_filer'.open('local:' .. vim.fn.getcwd()) end, 'goda-filer: 作業ディレクトリ')
-- 浮動ウィンドウを閉じる
map('<Esc>', function ()
    if float.is_float() then float.close() end
end, 'goda-filer: 閉じる')

local undo = 'setlocal shiftwidth< expandtab< foldenable< foldcolumn< signcolumn<'
    .. '| silent! nunmap <buffer> <CR>| silent! nunmap <buffer> gf| silent! nunmap <buffer> zo'
    .. '| silent! nunmap <buffer> cx| silent! nunmap <buffer> g.| silent! nunmap <buffer> ='
    .. '| silent! nunmap <buffer> <Esc>'
vim.b.undo_ftplugin = (vim.b.undo_ftplugin or '') == '' and undo or vim.b.undo_ftplugin .. '| ' .. undo
