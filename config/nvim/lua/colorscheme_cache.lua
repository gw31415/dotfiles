-- :colorscheme の結果 (全ハイライトグループと端末色) を保存しておき、次からは流し込むだけにする。
-- onedark は適用に 3〜4ms かかり起動時間で最大の項目だったが、流し込みは 0.5ms ほどで済む。
-- 保存したものは、rsplug の世代 (プラグインの版や lua_* の設定が変わると変わる) と
-- Neovim の版が同じ間だけ使う。設定を変えずに作り直したいときは stdpath('cache')/colorscheme を消す。
local M = {}

local dir = vim.fs.joinpath(vim.fn.stdpath 'cache', 'colorscheme')

---@param name string
---@param variant string
---@return string?
local function cache_path(name, variant)
    local generation = package.loaded['_rsplug/generation']
    if not generation then return nil end
    local key = table.concat({ name, variant, generation.id, tostring(vim.version()) }, '-')
    return vim.fs.joinpath(dir, (key:gsub('[^%w%.%-_]', '_')) .. '.mpack')
end

---@param path string
---@return table?
local function read(path)
    local f = io.open(path, 'rb')
    if not f then return nil end
    local ok, data = pcall(vim.mpack.decode, f:read '*a')
    f:close()
    return ok and type(data) == 'table' and data or nil
end

---@param name string
---@param variant string
---@param path string
local function write(name, variant, path)
    local data = {
        termguicolors = vim.o.termguicolors,
        highlights = vim.api.nvim_get_hl(0, {}),
        terminal_colors = {},
    }
    for i = 0, 15 do
        data.terminal_colors[i + 1] = vim.g['terminal_color_' .. i] or vim.NIL
    end
    vim.fn.mkdir(dir, 'p')
    -- 古い世代のものは要らないので消す
    for file in vim.fs.dir(dir) do
        if vim.startswith(file, name .. '-' .. variant .. '-') then
            os.remove(vim.fs.joinpath(dir, file))
        end
    end
    local f = io.open(path, 'wb')
    if not f then return end
    f:write(vim.mpack.encode(data))
    f:close()
end

---`:colorscheme {name}` と同じ結果にする。variant は同じ name で結果が変わる設定 (style 等) を表す。
---@param name string
---@param variant string
function M.colorscheme(name, variant)
    local path = cache_path(name, variant)
    local data = path and read(path)
    if not (path and data) then
        vim.cmd.colorscheme(name)
        if path then write(name, variant, path) end
        return
    end

    vim.api.nvim_exec_autocmds('ColorSchemePre', { pattern = name, modeline = false })
    if vim.g.colors_name then vim.cmd 'highlight clear' end
    vim.o.termguicolors = data.termguicolors
    for group, hl in pairs(data.highlights) do
        vim.api.nvim_set_hl(0, group, hl)
    end
    for i, color in ipairs(data.terminal_colors) do
        vim.g['terminal_color_' .. (i - 1)] = color ~= vim.NIL and color or nil
    end
    vim.g.colors_name = name
    vim.api.nvim_exec_autocmds('ColorScheme', { pattern = name, modeline = false })
end

return M
