-- netrw・nvim.dir (Neovim 0.13〜)・zipPlugin の代わりに、ディレクトリとアーカイブを goda-filer で開く (登録は nvim_rsplug/filer.toml)。
-- アーカイブは rclone の archive で読む (読むだけ)。読める形式は zip と squashfs。
local M = {}

local archive_exts = { 'zip', 'sqfs' }

local function spec_of(path)
    if path == '' then return nil end
    path = vim.fn.fnamemodify(path, ':p')
    if vim.fn.isdirectory(path) == 1 then return 'local:' .. path end
    local ext = (path:match '%.(%w+)$' or ''):lower()
    if vim.tbl_contains(archive_exts, ext) and vim.fn.filereadable(path) == 1 then
        return "rclone::archive,remote='" .. path:gsub("'", "''") .. "':"
    end
end

-- buf をそのウィンドウのまま goda-filer に読み替える (replace で <C-^> の戻り先が残る)
function M.open(buf)
    local spec = vim.bo[buf].buftype == '' and spec_of(vim.api.nvim_buf_get_name(buf))
    if not spec then return end
    vim.schedule(function ()
        local win = vim.api.nvim_buf_is_valid(buf) and vim.fn.bufwinid(buf) or -1
        if win == -1 then return end
        vim.api.nvim_win_call(win, function () vim.fn['goda_filer#open'](spec, { replace = buf }) end)
    end)
end

-- 起動引数 (nvim . や nvim x.zip)。:restart ではセッションがファイラを戻すので、引数のバッファは消すだけ
-- (残すと同じ名前のバッファをセッションが作れない)。
function M.startup()
    local buf = vim.api.nvim_get_current_buf()
    local name = vim.api.nvim_buf_get_name(buf)
    if vim.v.startreason ~= 'restart' then return M.open(buf) end
    if spec_of(name) or vim.startswith(name, 'goda-filer://') then
        vim.api.nvim_buf_delete(buf, { force = true })
    end
end

return M
