vim.loader.enable()

--------------------------------------------------------------------------------
-- 起動前に効かせる設定 (プラグインやバッファを読む前に要るもの)
-- 起動後でよいものは lua/init_lazy.lua に置く
--------------------------------------------------------------------------------

vim.g.loaded_node_provider = 0
vim.g.loaded_perl_provider = 0
vim.g.loaded_ruby_provider = 0
vim.g.loaded_python3_provider = 0

-- 使わない組み込みプラグイン
vim.g.loaded_netrwPlugin = true
vim.g.loaded_remote_plugins = true
vim.g.skip_loading_mswin = true
vim.g.loaded_tutor_mode_plugin = true
vim.g.loaded_2html_plugin = true
-- matchit は起動直後 (init_lazy) に読む
vim.g.loaded_matchit = true

vim.go.encoding = 'utf-8'
vim.opt_global.fencs = { 'utf-8', 'iso-2022-jp', 'euc-jp', 'sjis' }
vim.wo.number = true
-- :restart やファイルを開き直しても undo 履歴を残す。バッファを読む前に効かせる
vim.o.undofile = true
vim.go.winblend = 20
vim.go.pumblend = 20
vim.go.guifont = 'HackGen_Console_NF:h13'
if vim.g.ng then
    -- ng の初期ウィンドウサイズ
    vim.go.columns = 138
    vim.go.lines = 43
end
vim.opt.shiftwidth = 4
vim.opt.tabstop = 4
vim.go.cmdheight = 0
-- ShaDa の読み込み時間は履歴件数にほぼ比例する (既定 10000 件)
vim.go.history = 1000
vim.opt.fillchars = { eob = ' ', foldopen = '󱨉', foldclose = '', foldsep = ' ', foldinner = '' }

vim.filetype.add {
    filename = {
        Appfile = 'ruby',
        config = 'config'
    }
}

-- kakehashi の queries/ (TOML の lua_* の injection) を Neovim の treesitter でも使う。
-- kakehashi/ 配下に queries/ 以外の runtime 用ディレクトリ (lua/・plugin/ 等) を足すと
-- Neovim にも効くので、足すときは競合しないか確認する (.claude/rules/kakehashi-runtimepath.md 参照)。
vim.opt.runtimepath:append(vim.fn.expand '~/.config/kakehashi')
-- 上の injections.scm を Neovim で使うための #offset! の補正。vim.treesitter を読むと
-- 起動が 2ms ほど延びるので、init_lazy で入れる。起動時に TOML を開いたときは、
-- VimEnter で読むプラグイン (rainbow-delimiters 等) が解析するより前に FileType で入れる。
vim.api.nvim_create_autocmd('FileType', {
    pattern = 'toml',
    once = true,
    callback = function () require 'workarounds.offset_newline'.setup() end,
})

-- vim-guise は自分の環境変数に GUISE_ADDRESS を入れ、:terminal の子 nvim に受け渡す。
-- :restart の新サーバーはこれを古い値のまま継ぐので、guise が自分を子と誤認して
-- 死んだソケットへ接続し「guise is disabled due to connection failure」を出す。
-- 本物の子は親のジョブとして起動されるので $NVIM (親の v:servername) を持つが、
-- :restart の新サーバーは持たない。$NVIM が無いときの GUISE_ADDRESS は捨てる。
-- (0.12 は端末で打った nvim も --embed で起動するので、argv では区別できない)
-- guise の書き直しで変数名が GUISE_NVIM_ADDRESS から変わったので、名前が変わったら合わせる。
if vim.env.GUISE_ADDRESS and not vim.env.NVIM then
    vim.env.GUISE_ADDRESS = nil
end

--------------------------------------------------------------------------------
-- プラグイン (rsplug)
--------------------------------------------------------------------------------

dofile(vim.fn.expand '~/.cache/rsplug/init.lua')

-- rsplug --watch (LaunchAgent / systemd) が新しい世代を公開したら知らせる。
-- RSPLUG_GENERATION で世代を固定して起動したときは知らせない。
local ok, rsplug = pcall(require, 'rsplug')
if ok and not vim.env.RSPLUG_GENERATION then
    rsplug.watch(function (latest)
        local hint = vim.fn.exists(':restart') == 2 and ':restart で反映できます'
            or 'Neovim を再起動すると反映されます'
        vim.notify(('rsplug: 新しい世代 %s を公開しました。%s'):format(latest:sub(1, 8), hint))
    end)
end

--------------------------------------------------------------------------------
-- 起動後の設定と VeryLazy
--------------------------------------------------------------------------------

vim.schedule(function ()
    require 'init_lazy'
    vim.api.nvim_exec_autocmds('User', { pattern = 'VeryLazy', modeline = false })
end)
