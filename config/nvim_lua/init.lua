vim.loader.enable()

-- vim-guise は自分の環境変数に GUISE_ADDRESS を入れ、:terminal の子 nvim に受け渡す。
-- :restart の新サーバー (nvim --embed) はこれを古い値のまま継ぐので、guise が自分を
-- 子と誤認して死んだソケットへ接続し「guise is disabled due to connection failure」を出す。
-- guise の子は端末内の TUI であり --embed で起動されることはないので、そのときは捨てる。
if vim.env.GUISE_ADDRESS and vim.list_contains(vim.v.argv, '--embed') then
    vim.env.GUISE_ADDRESS = nil
end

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
