-- goda-filer.vim のバッファの割り当て (fyler の設定から移したもの)。
-- goda-filer はキーを割り当てない (2026-12-08 から。<Plug> だけを出す) ので、全部ここで割り当てる。
-- -・z 系 (開閉)・<C-l> (読み直す) は 2026-12-08 まで goda-filer の既定だったもの。
-- 空のディレクトリも開けば ▾ になり、o でその中に行を足せる (goda-filer の indent/goda_filer.vim。2026-12-07)。
-- 浮動ウィンドウ (<c-n>。lua/filer_float.lua) での開き方もここで決める。
-- ディレクトリへの移動は <CR>、開閉は z 系で分ける (2026-12-07 Ama)。
local float = require 'filer_float'

-- 1段を空白2つにする shiftwidth・expandtab は goda-filer の indent/goda_filer.vim が設定する
-- (>>・<< で1段ずつ動き、indent-blankline (tweaks.toml) のガイドも段に合う)。

-- 折りたたみは使わない (z 系は開閉に使う)。nvim-ufo は ui.toml で goda_filer を外してある。
-- 折りたたみの設定はウィンドウのものなので、このバッファを出すウィンドウごとに切る。
local function no_fold()
    vim.opt_local.foldenable = false
    vim.opt_local.foldcolumn = '0'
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
-- カーソルのディレクトリへ移動
map('cx', '<Plug>(goda-filer-enter)', 'goda-filer: ディレクトリへ移動')
-- 読み直す (編集の無いとき)
map('<C-l>', '<Plug>(goda-filer-refresh)', 'goda-filer: 読み直す')
-- 親のディレクトリへ (netrw と同じ)
map('-', '<Plug>(goda-filer-parent)', 'goda-filer: 親へ')
-- ディレクトリの開閉 (折りたたみの z と同じ形。折りたたみはこのバッファでは使わない)
map('za', '<Plug>(goda-filer-toggle)', 'goda-filer: 開閉')
map('zo', '<Plug>(goda-filer-expand)', 'goda-filer: 開く')
map('zO', '<Plug>(goda-filer-expand-recursive)', 'goda-filer: 下も全部開く')
map('zR', '<Plug>(goda-filer-expand-all)', 'goda-filer: 全部開く')
map('zc', '<Plug>(goda-filer-collapse)', 'goda-filer: 閉じる')
map('zC', '<Plug>(goda-filer-collapse-recursive)', 'goda-filer: 下も全部閉じる')
map('zM', '<Plug>(goda-filer-collapse-all)', 'goda-filer: 全部閉じる')
-- コミットのメッセージ全体 (gitlog:) を上に分けたバッファで編集する。:w で一覧の行に戻し、ファイラの :w で
-- reword する (lua/filer_message.lua。2026-12-08 Ama)。cx と同じく、Vim で動作の無い c の組み合わせに置く
map('cm', function () require 'filer_message'.edit() end, 'goda-filer: メッセージ全体を編集')
-- OS のアプリで開く。ローカルのパスの無いもの (rclone・ssh・アーカイブ・gittree の中) は、その項目だけを
-- マウントして開き、この Neovim を閉じたら外す (goda-filer.vim の docs/mount.md。2026-12-08 Ama)。
-- 項目の無い行ではファイラの root を開く。root (どこをマウントするか) と keep (いつ外すか) はここで決める
map('gx', function ()
    local filer = require 'goda_filer'
    local info = filer.info()
    local target = filer.entry() or (info and info.spec)
    if not target then return end
    local spec = type(target) == 'table' and target.spec or target
    require 'goda_filer.mount'.open(target, { root = spec, keep = 'nvim' })
end, 'goda-filer: OS のアプリで開く')
-- 隠しファイルの表示の切り替え
map('g.', '<Plug>(goda-filer-toggle-hidden)', 'goda-filer: 隠しファイル')
-- ローカルのファイラと、同じ場所の Git の変更の一覧 (gitstatus:) を行き来する (lua/filer_git.lua。2026-12-07 Ama)。
-- コミットのツリー全体 (gittree:) と変わったファイルだけ (gitdiff:) も gs で行き来する (spec のドメインを書き換える)。
-- 見せ方の切り替えは g. と同じく g に並べる
map('gs', function () require 'filer_git'.toggle() end, 'goda-filer: Git の変更の一覧と行き来する')
-- 作業ディレクトリへ移動
map('=', function () require 'goda_filer'.open('local:' .. vim.fn.getcwd()) end, 'goda-filer: 作業ディレクトリ')
-- 浮動ウィンドウを閉じる
map('<Esc>', function ()
    if float.is_float() then float.close() end
end, 'goda-filer: 閉じる')

-- gitstatus: (変更の一覧) のバッファでは、< でステージ、> でステージを外す (lua/filer_git.lua。2026-12-07 Ama)。
-- オペレータなので <ip・>j・ビジュアルの範囲にも効き、<<・>> は1行 (数を付けるとその行数)。
-- 書き換えるのは行の頭の状態2文字だけで、:w で git が動く。ここでは行を段で動かす <<・>> は使わない。
local git_ops = {}
if require 'filer_git'.is_git(vim.api.nvim_get_current_buf()) then
    local git = require 'filer_git'
    local function op(lhs, fn, desc)
        vim.keymap.set({ 'n', 'x' }, lhs, fn, { buffer = true, expr = true, desc = desc })
        vim.keymap.set('n', lhs .. lhs, function () return fn() .. '_' end, { buffer = true, expr = true, desc = desc })
        vim.list_extend(git_ops, { lhs, lhs .. lhs })
    end
    op('<', git.stage, 'goda-filer: ステージする')
    op('>', git.unstage, 'goda-filer: ステージを外す')
end

local undo = 'setlocal foldenable< foldcolumn<'
    .. '| silent! nunmap <buffer> <CR>| silent! nunmap <buffer> gf| silent! nunmap <buffer> <C-l>'
    .. '| silent! nunmap <buffer> -| silent! nunmap <buffer> za| silent! nunmap <buffer> zo| silent! nunmap <buffer> zO'
    .. '| silent! nunmap <buffer> zR| silent! nunmap <buffer> zc| silent! nunmap <buffer> zC| silent! nunmap <buffer> zM'
    .. '| silent! nunmap <buffer> cx| silent! nunmap <buffer> cm| silent! nunmap <buffer> g.| silent! nunmap <buffer> ='
    .. '| silent! nunmap <buffer> <Esc>| silent! nunmap <buffer> gs| silent! nunmap <buffer> gx'
for _, lhs in ipairs(git_ops) do
    undo = undo .. '| silent! nunmap <buffer> ' .. lhs .. (#lhs == 1 and '| silent! xunmap <buffer> ' .. lhs or '')
end
vim.b.undo_ftplugin = (vim.b.undo_ftplugin or '') == '' and undo or vim.b.undo_ftplugin .. '| ' .. undo
