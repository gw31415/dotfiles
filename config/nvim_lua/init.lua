vim.loader.enable()

-- kakehashi の queries/ (TOML の lua_* の injection) を Neovim の treesitter でも使う。
-- kakehashi/ 配下に queries/ 以外の runtime 用ディレクトリ (lua/・plugin/ 等) を足すと
-- Neovim にも効くので、足すときは競合しないか確認する (.claude/rules/kakehashi-runtimepath.md 参照)。
vim.opt.runtimepath:append(vim.fn.expand '~/.config/kakehashi')
-- 上の injections.scm を Neovim で使うための #offset! の補正。
require 'workarounds.offset_newline'.setup()

-- vim-guise は自分の環境変数に GUISE_NVIM_ADDRESS を入れ、:terminal の子 nvim に受け渡す。
-- :restart の新サーバーはこれを古い値のまま継ぐので、guise が自分を子と誤認して
-- 死んだソケットへ接続し「connection failed: connection refused」を出す。
-- 本物の子は親のジョブとして起動されるので $NVIM (親の v:servername) を持つが、
-- :restart の新サーバーは持たない。$NVIM が無いときの GUISE_NVIM_ADDRESS は捨てる。
-- (0.12 は端末で打った nvim も --embed で起動するので、argv では区別できない)
if vim.env.GUISE_NVIM_ADDRESS and not vim.env.NVIM then
    vim.env.GUISE_NVIM_ADDRESS = nil
end

dofile(vim.fn.expand '~/.cache/rsplug/init.lua')

-- tree-sitter ベースのコメントのテキストオブジェクト (config/nvim_lua/commentobj/)。
-- 将来プラグイン化して rsplug の on_map に移す。それまでは <Plug> を定義するだけの plugin.lua を直接読む。
require 'commentobj.plugin'
vim.keymap.set({ 'x', 'o' }, 'ic', '<Plug>(commentobj-inner)')
vim.keymap.set({ 'x', 'o' }, 'ac', '<Plug>(commentobj-around)')
vim.keymap.set({ 'x', 'o' }, 'aC', '<Plug>(commentobj-around-big)')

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
