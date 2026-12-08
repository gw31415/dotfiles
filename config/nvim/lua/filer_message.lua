-- goda-filer の gitlog: (コミットの一覧) で、カーソルの行のコミットのメッセージ全体 (複数行の件名・本文) を
-- 上に分けたバッファで編集する。:w で一覧の行に戻し (件名がその行になる)、ファイラの :w で確認の窓を通して
-- reword する。プラグインは一覧を1行だけで出し、全体の編集は long_label・set_long_label で利用者が作る
-- (2026-12-08 Ama。goda-filer.vim の docs/gitlog.md)。
local M = {}

function M.edit()
    local filer = require 'goda_filer'
    local buf = vim.api.nvim_get_current_buf()
    local long, err = filer.long_label(buf, vim.fn.line '.')
    if not long then
        return vim.notify('goda-filer: ' .. err, vim.log.levels.WARN)
    end
    local name = ('goda-filer-message://%d/%d'):format(buf, long.id)
    vim.cmd 'split'
    local mb = vim.fn.bufnr(name)
    if mb ~= -1 then
        vim.api.nvim_win_set_buf(0, mb)
        return
    end
    mb = vim.api.nvim_create_buf(false, true)
    vim.api.nvim_win_set_buf(0, mb)
    vim.bo[mb].buftype = 'acwrite'
    vim.bo[mb].bufhidden = 'wipe'
    vim.api.nvim_buf_set_name(mb, name)
    local lines = vim.split(long.text, '\n', { plain = true })
    if lines[#lines] == '' then table.remove(lines) end
    vim.api.nvim_buf_set_lines(mb, 0, -1, false, lines)
    vim.bo[mb].filetype = long.filetype ~= '' and long.filetype or 'gitcommit'
    vim.bo[mb].modified = false
    vim.api.nvim_create_autocmd('BufWriteCmd', {
        buffer = mb,
        callback = function ()
            local text = table.concat(vim.api.nvim_buf_get_lines(mb, 0, -1, false), '\n') .. '\n'
            local ok, e = filer.set_long_label(buf, long.id, text)
            if ok then
                vim.bo[mb].modified = false
            else
                vim.notify('goda-filer: ' .. e, vim.log.levels.ERROR)
            end
        end,
    })
end

return M
