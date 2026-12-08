-- goda-filer の gitlog: (コミットの一覧) で、カーソルの行のコミットのメッセージ全体 (複数行の件名・本文) を
-- 上に分けたバッファで編集する。:w で一覧の行に戻し (1行目がその行になる)、ファイラの :w で確認の窓を通して
-- reword する。プラグインは一覧を1行だけで出し、全体の編集は label・set_label で利用者が作る
-- (2026-12-08 Ama。goda-filer.vim の docs/gitlog.md)。
local M = {}

function M.edit()
    local filer = require 'goda_filer'
    local buf = vim.api.nvim_get_current_buf()
    local entry = filer.entry()
    local long, err = filer.label(buf, entry and entry.lnum)
    if not long then
        return vim.notify('goda-filer: ' .. (err or 'no entry on this line'), vim.log.levels.WARN)
    end
    local name = ('goda-filer-message://%d/%d'):format(buf, entry.id)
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
    local lines = vim.split(long, '\n', { plain = true })
    if lines[#lines] == '' then table.remove(lines) end
    vim.api.nvim_buf_set_lines(mb, 0, -1, false, lines)
    vim.bo[mb].filetype = 'gitcommit'
    vim.bo[mb].modified = false
    vim.api.nvim_create_autocmd('BufWriteCmd', {
        buffer = mb,
        callback = function ()
            local text = table.concat(vim.api.nvim_buf_get_lines(mb, 0, -1, false), '\n') .. '\n'
            -- 一覧の行が動いていても、同じコミットの行に書く
            local lnum
            for _, x in ipairs(filer.entries(buf)) do
                if x.id == entry.id then lnum = x.lnum end
            end
            if not lnum then
                return vim.notify('goda-filer: そのコミットはもう一覧に無い', vim.log.levels.ERROR)
            end
            local ok, e = filer.set_label(buf, lnum, text)
            if ok then
                vim.bo[mb].modified = false
            else
                vim.notify('goda-filer: ' .. e, vim.log.levels.ERROR)
            end
        end,
    })
end

return M
