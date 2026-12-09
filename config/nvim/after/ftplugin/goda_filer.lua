-- goda-filer のバッファのキー。プラグインの既定 (<CR>・-・z 系・gx) に足し、<CR>・gx は置き換える。
local float = require 'filer_float'
local buf = vim.api.nvim_get_current_buf()

local function cwd() require 'goda_filer'.open('local:' .. vim.fn.getcwd()) end
local function close_float() if float.is_float() then float.close() end end
local function edit_message() require 'filer_message'.edit() end
local function toggle_git() require 'filer_git'.toggle() end

-- OS のアプリで開く。ローカルのパスの無いもの (rclone・ssh・アーカイブの中) はマウントし、Neovim を閉じたら外す
local function system_open()
    local filer = require 'goda_filer'
    local entry = filer.entry()
    local target = entry or (filer.info() or {}).spec
    if not target then return end
    require 'goda_filer.mount'.open(target, { root = entry and entry.spec or target, keep = 'nvim' })
end

local maps = {
    { '<CR>',  float.select,                    '開く (浮動ウィンドウのファイルは元のウィンドウで)' },
    { 'gf',    float.select,                    '開く' },
    { 'cx',    '<Plug>(goda-filer-open)',       'ディレクトリへ移動' },
    { '=',     cwd,                             '作業ディレクトリへ' },
    { 'g.',    '<Plug>(goda-filer-toggle-hidden)', '隠しファイル' },
    { 'gs',    toggle_git,                      'Git の変更の一覧と行き来する' },
    { 'gx',    system_open,                     'OS のアプリで開く' },
    { 'cm',    edit_message,                    'コミットのメッセージ全体を編集 (gitlog:)' },
    { '<C-l>', '<Plug>(goda-filer-refresh)',    '読み直す' },
    { '<Esc>', close_float,                     '浮動ウィンドウを閉じる' },
}

-- Git の変更の一覧 (gitstatus:) では < でステージ、> で外す。オペレータなので <<・>ip・ビジュアルにも効く
local git_ops = {}
if require 'filer_git'.is_git(buf) then
    local git = require 'filer_git'
    git_ops = {
        { '<', git.stage,   'ステージする' },
        { '>', git.unstage, 'ステージを外す' },
    }
end

local undo = { 'setlocal foldcolumn<' }
for _, m in ipairs(maps) do
    vim.keymap.set('n', m[1], m[2], { buffer = true, nowait = true, desc = 'goda-filer: ' .. m[3] })
    table.insert(undo, 'silent! nunmap <buffer> ' .. m[1])
end
for _, m in ipairs(git_ops) do
    local lhs, fn, desc = m[1], m[2], 'goda-filer: ' .. m[3]
    vim.keymap.set({ 'n', 'x' }, lhs, fn, { buffer = true, expr = true, desc = desc })
    vim.keymap.set('n', lhs .. lhs, function () return fn() .. '_' end, { buffer = true, expr = true, desc = desc })
    vim.list_extend(undo, { 'silent! nunmap <buffer> ' .. lhs, 'silent! xunmap <buffer> ' .. lhs, 'silent! nunmap <buffer> ' .. lhs .. lhs })
end

-- 折りたたみの列は出さない (z 系はディレクトリの開閉に使う)。ウィンドウの設定なので、出すウィンドウごとに
local function no_foldcolumn() vim.opt_local.foldcolumn = '0' end
no_foldcolumn()
vim.api.nvim_create_autocmd('BufWinEnter', {
    group = vim.api.nvim_create_augroup('goda_filer_foldcolumn_' .. buf, {}),
    buffer = buf,
    callback = no_foldcolumn,
})

if (vim.b.undo_ftplugin or '') ~= '' then table.insert(undo, 1, vim.b.undo_ftplugin) end
vim.b.undo_ftplugin = table.concat(undo, ' | ')
