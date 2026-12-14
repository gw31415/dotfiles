vim.loader.enable()

-- 設定は rsplug の TOML (config/nvim_rsplug/*.toml) に、関係するプラグインごとにまとめている。
-- 起動前に効かせるものは各 TOML の lua_start、起動後でよいものは lua/init_lazy.lua に置く。
local rsplug_init = vim.fn.expand '~/.cache/rsplug/init.lua'
if vim.uv.fs_stat(rsplug_init) then
    dofile(rsplug_init)

    -- WORKAROUND: rsplug.nvim#80 までのつなぎ。emmylua_ls に今の世代のプラグインだけを読ませる
    -- (lua/workarounds/emmylua_library.lua)。#80 が入ったら、そのファイルの「消すとき」に従ってこの行も消す
    require 'workarounds.emmylua_library'.setup()
else
    vim.notify('rsplug の init.lua がまだ無い。`rsplug` を実行して作る', vim.log.levels.WARN)
end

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
