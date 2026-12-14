vim.opt_global.helplang = 'ja,en'

vim.opt.cursorline = true
vim.opt.cursorcolumn = true
vim.opt.splitbelow = true
vim.opt.laststatus = 3
vim.opt.scrolloff = 3
vim.opt.smoothscroll = true
vim.opt.diffopt:append { 'algorithm:histogram' }

-- Use ripgrep for :grep
vim.opt.grepprg = 'rg --vimgrep --no-heading --smart-case'
vim.opt.grepformat = '%f:%l:%c:%m,%f:%l:%m'

-- Emacs-like keybindings in insert and command mode
vim.cmd [[
	ino <c-f> <c-g>U<right>
	ino <c-b> <c-g>U<left>
	ino <c-p> <c-g>U<up>
	ino <c-n> <c-g>U<down>
	ino <c-d> <c-g>U<del>
	ino <expr> <c-a> col('.') == match(getline('.'), '\S') + 1 ?
		\ repeat('<C-G>U<Left>', col('.') - 1) :
		\ (col('.') < match(getline('.'), '\S') ?
		\     repeat('<C-G>U<Right>', match(getline('.'), '\S') + 0) :
		\     repeat('<C-G>U<Left>', col('.') - 1 - match(getline('.'), '\S')))
	ino <expr> <c-e> repeat('<C-G>U<Right>', col('$') - col('.'))

	cno <c-f> <right>
	cno <c-b> <left>
	cno <c-p> <up>
	cno <c-n> <down>
	cno <c-d> <del>
	cno <c-a> <home>
	cno <c-e> <end>
]]

-- lib.toml の lua_start で止めておいた matchit をここで読む
vim.g.loaded_matchit = nil
vim.cmd.packadd 'matchit'

local path_sep = package.config:sub(1, 1) == '\\' and ';' or ':'

-- mise の shims を PATH に足す。mise を有効にしたシェルから起動したときは実体 (installs) のパスが
-- 並んでいるので、shims は最後に足して実体を先に使う (shim を通すと 1 回ごとに mise が起動する)。
-- GUI や launchd から起動して実体のパスが無いときは、/usr/bin の python3・ruby・git より先になるよう先頭に足す。
do
    local data = vim.env.HOME .. '/.local/share/mise'
    local shims = data .. '/shims'
    local path = vim.env.PATH or ''
    local entries = vim.split(path, path_sep, { plain = true, trimempty = true })
    if not vim.tbl_contains(entries, shims) then
        if path:find(data .. '/installs/', 1, true) then
            vim.env.PATH = path .. path_sep .. shims
        else
            vim.env.PATH = shims .. path_sep .. path
        end
    end
end

-- 作業ディレクトリ (起動時と :cd のとき) の node_modules/.bin を PATH の先頭に足す。
-- 開いたファイルごとには足さない (よそのリポジトリのファイルを開いただけで、その中のコマンドが
-- git や LSP より先に見つかってしまうため。BufEnter のたびに上へたどる手間も省く)。
local added_bin
local function prepend_node_modules_bin(path)
    -- 自分で足した 1 件だけを戻す。移動先に node_modules が無いときも。
    local path_entries = vim.split(vim.env.PATH or '', path_sep, { plain = true })
    if added_bin then
        for i, entry in ipairs(path_entries) do
            if entry == added_bin then
                table.remove(path_entries, i)
                vim.env.PATH = table.concat(path_entries, path_sep)
                break
            end
        end
        added_bin = nil
    end

    local node_modules_dir = vim.fs.find('node_modules', {
        path = path,
        upward = true,
        type = 'directory'
    })[1]
    if not node_modules_dir then return end

    local bin_dir = vim.fs.joinpath(node_modules_dir, '.bin')
    if vim.fn.isdirectory(bin_dir) == 0 then return end

    if path_entries[1] == bin_dir then return end
    added_bin = bin_dir

    vim.env.PATH = bin_dir .. path_sep .. (vim.env.PATH or '')
end

prepend_node_modules_bin(vim.fn.getcwd())
vim.api.nvim_create_autocmd('DirChanged', {
    callback = function () prepend_node_modules_bin(vim.fn.getcwd()) end
})

-- 再起動は標準の ZR (:restart)。セッション（タブ・バッファ等）は :restart が自分で
-- 保存・復元し、undo 履歴は 'undofile' で引き継ぐ (lib.toml で設定)。

--------------------------------------------------------------------------------
-- Tree-sitter: パーサとクエリは kakehashi のデータディレクトリを共有する
--------------------------------------------------------------------------------
-- kakehashi のデータディレクトリは parser/<lang>.so と queries/<lang>/*.scm を持ち、
-- Neovim の runtimepath と同じ形をしている。runtimepath に足すだけで
-- vim.treesitter が標準の探し方でパーサとクエリを見つける (nvim-treesitter は使わない)。
-- 末尾に足すので、Neovim 同梱のパーサ・クエリ (lua・vim・markdown 等) が優先される。
-- パーサは kakehashi が開いた言語ごとに自動で入れる。
do
    -- kakehashi の injections.scm を Neovim で使うための #offset! の補正 (tweaks.toml の kakehashi の lua_start 参照)
    require 'workarounds.offset_newline'.setup()

    local dirs = {}
    if vim.env.KAKEHASHI_DATA_DIR then
        table.insert(dirs, vim.env.KAKEHASHI_DATA_DIR)
    end
    table.insert(dirs, (vim.env.XDG_DATA_HOME or vim.fs.joinpath(vim.env.HOME, '.local/share')) .. '/kakehashi')
    table.insert(dirs, vim.fs.joinpath(vim.env.HOME, 'Library/Application Support/kakehashi'))
    for _, dir in ipairs(dirs) do
        if vim.fn.isdirectory(dir) == 1 then
            vim.opt.runtimepath:append(dir)
        end
    end

    -- kakehashi が付かないバッファでも使うパーサは、無ければ kakehashi に入れさせる
    -- (diff: actions-preview.nvim が delta 不在時のプレビューで vim.treesitter.start する)
    do
        local ok, loaded = pcall(vim.treesitter.language.add, 'diff')
        if not (ok and loaded) and vim.fn.executable 'kakehashi' == 1 then
            vim.system { 'kakehashi', 'language', 'install', 'diff' }
        end
    end

    local function start(buf)
        -- 前回の kakehashi の色を貼っている間は起動しない (semantic_tokens_snapshot.lua)
        if vim.b[buf].semantic_tokens_snapshot then return end
        if vim.bo[buf].filetype ~= '' then pcall(vim.treesitter.start, buf) end
    end
    vim.api.nvim_create_autocmd('FileType', {
        group = vim.api.nvim_create_augroup('vim-treesitter-start', {}),
        callback = function (args) start(args.buf) end
    })
    -- 起動時に開いたバッファは、ここに来る前に FileType が済んでいる
    for _, buf in ipairs(vim.api.nvim_list_bufs()) do
        if vim.api.nvim_buf_is_loaded(buf) then start(buf) end
    end
end

-- 空行での編集開始時に自動でインデント
for _, key in ipairs { 'a', 'A', 'i', 'I' } do
    vim.keymap.set('n', key, function ()
        return vim.fn.empty(vim.fn.getline('.')) == 1 and '"_cc' or key
    end, { expr = true }
    )
end

-- 残りのウィンドウが特殊ウィンドウのみである場合、終了する
-- https://zenn.dev/vim_jp/articles/ff6cd224fab0c7
-- 浮動ウィンドウは数えない (:Git の端末や補完・通知の窓。閉じるときも、そこから Neovim を終えない)。
-- acwrite (goda-filer・gitstatus: など、名前の付いた中身のバッファ) は普通のバッファと同じに扱う。
-- これが無いと、gitstatus: から :Git commit したメッセージを ZZ で閉じたとき、:only! で
-- :Git の窓 (git の端末) まで閉じて git を殺し、コミットできなかった (2026-12-09 Ama)。
local function is_float(win)
    return vim.api.nvim_win_get_config(win).relative ~= ''
end
vim.api.nvim_create_autocmd('QuitPre', {
    callback = function ()
        local current_win = vim.api.nvim_get_current_win()
        if is_float(current_win) then return end
        -- git のエディタ (:Git commit のメッセージ。lua/gitterm.lua) を閉じても終えない。git が待っている。
        if vim.b.gitterm_editor then return end
        for _, win in ipairs(vim.api.nvim_list_wins()) do
            -- カレント以外の、浮動でないウィンドウを調べる
            if win ~= current_win and not is_float(win) then
                local bt = vim.bo[vim.api.nvim_win_get_buf(win)].buftype
                -- 中身のバッファがあればループ終了
                if bt == '' or bt == 'acwrite' then
                    return
                end
            end
        end
        -- ここまで来たらカレント以外がすべて特殊ウィンドウということなので
        -- カレント以外をすべて閉じる
        vim.cmd.only({ bang = true })
        -- この後、ウィンドウ1つの状態でquitが実行されるので、Vimが終了する
    end,
    desc = 'Close all special buffers and quit Neovim'
})

--------------------------------------------------------------------------------
-- Global Mappings/Configs used in LSP
--------------------------------------------------------------------------------

-- 静的な capabilities は Neovim の既定に任せ、サーバ側からの動的登録を受け付ける
vim.lsp.config('*', {
    capabilities = {
        textDocument = {
            foldingRange = {
                dynamicRegistration = true
            }
        },
        workspace = {
            didChangeWatchedFiles = {
                dynamicRegistration = true
            }
        }
    }
})

vim.api.nvim_create_autocmd('LspAttach', {
    callback = function (args)
        vim.lsp.document_color.enable(true, { bufnr = args.buf }, { style = 'virtual' })

        local bufopts = { silent = true, buffer = true }
        vim.keymap.set('n', 'gD', vim.lsp.buf.declaration, bufopts)
        vim.keymap.set('n', 'gd', vim.lsp.buf.definition, bufopts)
    end
})

--------------------------------------------------------------------------------
-- fzyselect.vim - Custom tweaks
--------------------------------------------------------------------------------

-- fzyselect.vim は読み込みトリガーを持たないので、プラグイン側の lua_after には置けない
vim.defer_fn(function ()
    vim.ui.select = function (...) return require 'fzyselect'.start(...) end
end, 1000)
