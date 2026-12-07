-- WORKAROUND: rsplug.nvim#80 (https://github.com/gw31415/rsplug.nvim/issues/80) までのつなぎ。
-- emmylua_ls に、この Neovim が起動した rsplug の世代のプラグインだけを読ませる。
--
-- なぜ要るか:
--   .emmyrc.lua は io が使えず世代の中身 (pack/_gen/generations/<世代ID>.json) を読めないので、
--   これまで ~/.cache/rsplug/pack/_gen/opt を丸ごと library にしていた。opt には保持中の
--   全世代のプラグインが並ぶため (2026-12-07 の OCI で 467 個、今の世代は 71 個)、
--   初期化が 24〜32 秒・約 1.9 GB かかっていた。今の世代だけなら約 4 秒・約 0.4 GB。
--
-- 何をするか:
--   今の世代の opt のディレクトリを ':' でつないで環境変数 EMMYLUA_RSPLUG_LIBRARY に入れる。
--   kakehashi とその下の emmylua_ls はこの環境を受け継ぎ、.emmyrc.lua がそれを library にする。
--   Neovim の外で起動した emmylua_ls (emmylua_check など) には付かず、.emmyrc.lua は従来どおり
--   opt を丸ごと読む。
--
-- 消すとき (rsplug.nvim#80 が入って、世代ディレクトリと Neovim の外から require できる入口ができたら):
--   1. .emmyrc.lua の EMMYLUA_RSPLUG_LIBRARY と opt を使う部分を、#80 の入口を require して
--      返った世代ディレクトリを library に足す形に書き換える。
--   2. このファイルと、config/nvim/init.lua の require 'workarounds.emmylua_library' の行を消す。
--   rsplug の世代の形が変わった (#80 の M が渡ってきた、世代の JSON の形が違う) ことに
--   気付いたら、Neovim の起動時に一度だけ警告する (下の warn_removable)。
local M = {}

local function warn_removable(reason)
    vim.schedule(function ()
        vim.notify(('[emmylua_library] rsplug の世代の形が変わりました (%s)。rsplug.nvim#80 が入ったなら、'
            .. '.emmyrc.lua を新しい入口に向け、config/nvim/lua/workarounds/emmylua_library.lua と '
            .. 'init.lua のその呼び出しを消してください。'):format(reason), vim.log.levels.WARN)
    end)
end

function M.setup()
    local generation = package.loaded['_rsplug/generation']
    if type(generation) ~= 'table' or not generation.id or not generation.root then
        return warn_removable '_rsplug/generation に id と root が無い'
    end
    -- 今の形は { id, root } だけ。#80 は世代ディレクトリのパスなどを足すので、それ以外のキーがあれば知らせる。
    for key in pairs(generation) do
        if key ~= 'id' and key ~= 'root' then
            return warn_removable(('_rsplug/generation に %s がある'):format(tostring(key)))
        end
    end
    local gen_dir = vim.fs.joinpath(generation.root, 'pack/_gen')
    local file = vim.fs.joinpath(gen_dir, 'generations', generation.id .. '.json')
    local ok, data = pcall(function ()
        return vim.json.decode(table.concat(vim.fn.readfile(file), '\n'))
    end)
    if not ok or type(data) ~= 'table' or type(data.entries) ~= 'table' then
        return warn_removable '世代の JSON が読めない'
    end
    if data.version ~= 2 then
        return warn_removable(('世代の JSON の version が %s'):format(tostring(data.version)))
    end
    local dirs = {}
    for _, entry in ipairs(data.entries) do
        if type(entry) == 'string' and entry:match '^opt/' then
            dirs[#dirs + 1] = vim.fs.joinpath(gen_dir, entry)
        end
    end
    if #dirs == 0 then return warn_removable '世代に opt/ のパッケージが無い' end
    vim.env.EMMYLUA_RSPLUG_LIBRARY = table.concat(dirs, ':')
end

return M
