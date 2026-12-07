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
--   rsplug が今の世代を指す固定の場所を持つようになったら、.emmyrc.lua をそこに向けて
--   このファイルと init.lua の呼び出しを消す。
local M = {}

function M.setup()
    local generation = package.loaded['_rsplug/generation']
    if type(generation) ~= 'table' or not generation.id or not generation.root then return end
    local gen_dir = vim.fs.joinpath(generation.root, 'pack/_gen')
    local file = vim.fs.joinpath(gen_dir, 'generations', generation.id .. '.json')
    local ok, data = pcall(function ()
        return vim.json.decode(table.concat(vim.fn.readfile(file), '\n'))
    end)
    if not ok or type(data) ~= 'table' or type(data.entries) ~= 'table' then return end
    local dirs = {}
    for _, entry in ipairs(data.entries) do
        if type(entry) == 'string' and entry:match '^opt/' then
            dirs[#dirs + 1] = vim.fs.joinpath(gen_dir, entry)
        end
    end
    if #dirs > 0 then vim.env.EMMYLUA_RSPLUG_LIBRARY = table.concat(dirs, ':') end
end

return M
