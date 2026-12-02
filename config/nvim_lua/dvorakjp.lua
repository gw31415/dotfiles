-- Dvorak 用のローマ字表 (ローマ字 → かな)。表そのものは config/goda-skk/kana_dvorak.json にあり、
-- goda-skk の設定 (Go) と goda-anymotion の kasane (ここから渡す) が同じ表を使う。
-- このファイルは ~/.config/nvim/lua から symlink で読まれるので、実体の場所から JSON を探す。
local here = vim.uv.fs_realpath(debug.getinfo(1, 'S').source:sub(2))
local path = vim.fs.joinpath(vim.fs.dirname(here), '..', 'goda-skk', 'kana_dvorak.json')
local ok, romaji = pcall(function () return vim.json.decode(table.concat(vim.fn.readfile(path), '\n')) end)
if not ok then
    vim.notify('dvorakjp: ' .. path .. ' を読めません: ' .. tostring(romaji), vim.log.levels.WARN)
    romaji = {}
end

return { romaji = romaji }
