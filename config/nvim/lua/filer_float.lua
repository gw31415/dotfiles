-- goda-filer.vim を浮動ウィンドウで開く (fyler の toggle { kind = 'floating' } の代わり)。
-- goda-filer はウィンドウを扱わないので、ここで持つ。中の操作は after/ftplugin/goda_filer.lua。
local M = {}

local float = { win = nil, prev = nil }

-- win が今の浮動ファイラのウィンドウか。
function M.is_float(win)
    win = (win == nil or win == 0) and vim.api.nvim_get_current_win() or win
    return float.win ~= nil and win == float.win and vim.api.nvim_win_is_valid(win)
end

function M.close()
    if float.win and vim.api.nvim_win_is_valid(float.win) then
        vim.api.nvim_win_close(float.win, true)
    end
    float.win = nil
    if float.prev and vim.api.nvim_win_is_valid(float.prev) then
        vim.api.nvim_set_current_win(float.prev)
    end
end

-- 開いていれば閉じ、無ければ今の作業ディレクトリを浮動ウィンドウで開く。
-- カーソルは今のファイルの行に置く (作業ディレクトリの直下にあるとき)。
function M.toggle()
    if float.win and vim.api.nvim_win_is_valid(float.win) then
        return M.close()
    end
    local cur = vim.api.nvim_buf_get_name(0)
    local cwd = vim.fn.getcwd()
    float.prev = vim.api.nvim_get_current_win()
    local width = math.floor(vim.o.columns * 0.8)
    local height = math.floor((vim.o.lines - vim.o.cmdheight) * 0.8)
    local scratch = vim.api.nvim_create_buf(false, true)
    vim.bo[scratch].bufhidden = 'wipe'
    -- 空で名前の無いバッファは :edit が使い回す (Vim の仕様) ので、名前を付けておく。付けないと
    -- goda-filer が開く :edit がこのバッファをファイラにし、下の判定で開けなかったとして閉じる
    -- (ファイラのバッファが残っていない最初の <c-n> が効かなかった)。
    vim.api.nvim_buf_set_name(scratch, ('goda-filer-float-%d'):format(scratch))
    float.win = vim.api.nvim_open_win(scratch, true, {
        relative = 'editor',
        width = width,
        height = height,
        row = math.floor((vim.o.lines - vim.o.cmdheight - height) / 2),
        col = math.floor((vim.o.columns - width) / 2),
        border = 'rounded',
    })
    local ok, err = pcall(vim.fn['goda_filer#open'], 'local:' .. cwd)
    if not ok or vim.api.nvim_win_get_buf(float.win) == scratch then
        M.close()
        if not ok then vim.notify(tostring(err), vim.log.levels.ERROR) end
        return
    end
    if cur ~= '' and vim.fs.dirname(cur) == cwd then
        local name = vim.fs.basename(cur)
        for i, line in ipairs(vim.api.nvim_buf_get_lines(0, 0, -1, false)) do
            -- 行は "/<id> <name>" (ディレクトリは末尾に /)
            if line:match('^/%d+ (.*)$') == name then
                vim.api.nvim_win_set_cursor(0, { i, 0 })
                break
            end
        end
    end
end

-- カーソル行を開く: ディレクトリはそこへ移動し (根にする)、ファイルは開く。開閉は z 系で別にする。
-- 浮動ウィンドウのファイルは、浮動ウィンドウを閉じてから元のウィンドウで開く。
function M.select()
    local filer = require 'goda_filer'
    local e = filer.entry()
    if not e then return end
    if e.dir then return filer.run 'enter' end
    if not M.is_float() then return filer.run 'select' end
    M.close()
    require 'filer_route'.open { spec = e.spec, dir = false, new = false, local_path = e.local_path, name = e.name }
end

return M
