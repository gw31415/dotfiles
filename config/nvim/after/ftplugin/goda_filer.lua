-- goda-filer.vim のバッファの割り当て (fyler の設定から移したもの)。
-- goda-filer の既定 (ftplugin/goda_filer.vim) は <CR>・-・za・zc・zM・gx・<C-l> で、ここではそれに足す。
-- 浮動ウィンドウ (<c-n>。lua/filer_float.lua) での開き方もここで決める。
local float = require 'filer_float'

-- goda-filer は1段を空白2つで書く。>>・<< で1段ずつ動かし、indent-blankline (tweaks.toml) の
-- ガイドを段に合わせる (fyler の indent_guides の代わり)。
vim.bo.shiftwidth = 2
vim.bo.expandtab = true
local function map(lhs, rhs, desc)
    vim.keymap.set('n', lhs, rhs, { buffer = true, nowait = true, desc = desc })
end

-- 開く (ディレクトリなら開閉)。浮動ウィンドウでは閉じてから元のウィンドウで開く
map('<CR>', float.select, 'goda-filer: 開く')
-- ファイルを開く / ディレクトリへ移動
map('gf', function ()
    local e = require 'goda_filer'.entry()
    if e and e.dir then
        require 'goda_filer'.run 'enter'
    else
        float.select()
    end
end, 'goda-filer: 開く・移動')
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

local undo = 'setlocal shiftwidth< expandtab<'
    .. '| silent! nunmap <buffer> <CR>| silent! nunmap <buffer> gf| silent! nunmap <buffer> cx'
    .. '| silent! nunmap <buffer> g.| silent! nunmap <buffer> =| silent! nunmap <buffer> <Esc>'
vim.b.undo_ftplugin = (vim.b.undo_ftplugin or '') == '' and undo or vim.b.undo_ftplugin .. '| ' .. undo
