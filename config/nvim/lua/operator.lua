-- g@ (operatorfunc) でオペレータを作るためのユーティリティ。
--
--   vim.keymap.set({ 'n', 'x' }, 'gq', require 'operator'.stay_cursor 'gq', { expr = true })
--   vim.keymap.set({ 'n', 'x' }, '<C-g>a', require 'operator'.create(function (_, first, last) ... end,
--       { highlight = true }), { expr = true })
--
-- 返す関数は expr マッピング用で、呼ぶと 'g@' を返す。
-- 'operatorfunc' には常に M._opfunc を登録し、実際に動かす関数は pending に覚える。
-- . で繰り返したときは g@ が M._opfunc を呼び直すので、最後に使ったオペレータがもう一度動く。

local M = {}

---@alias operator.Type 'char' | 'line' | 'block'
---@class operator.Opts
---@field stay_cursor? boolean 実行後にカーソルと画面を、オペレータを押した時点の位置に戻す
---@field highlight?   boolean fn を呼ぶ間、対象範囲を Visual でハイライトする

---@type { fn: fun(type: operator.Type, first: integer, last: integer), opts: operator.Opts }?
local pending
---@type vim.fn.winsaveview.ret?
local view

--- '[ から '] までを Visual でハイライトし、消す関数を返す
---@param type operator.Type
local function highlight(type)
    local _, line1, col1 = unpack(vim.fn.getpos "'[")
    local _, line2, col2 = unpack(vim.fn.getpos "']")
    if type == 'line' then
        col1, col2 = 1, #vim.fn.getline(line2)
    end
    local ids = {}
    -- 画面外の行は描かれないので、表示範囲の末尾までで止める
    for line = line1, math.min(line2, vim.fn.line 'w$') do
        if line ~= line1 and line ~= line2 then
            table.insert(ids, vim.fn.matchaddpos('Visual', { line }))
        else
            local first = line == line1 and col1 or 1
            local last = line == line2 and col2 or #vim.fn.getline(line)
            for col = first, last do
                table.insert(ids, vim.fn.matchaddpos('Visual', { { line, col } }))
            end
        end
    end
    vim.cmd.redraw()
    return function ()
        for _, id in ipairs(ids) do
            pcall(vim.fn.matchdelete, id)
        end
        vim.cmd.redraw()
    end
end

---@param type operator.Type
function M._opfunc(type)
    if not pending then return end
    local clear = pending.opts.highlight and highlight(type)
    local ok, err = pcall(pending.fn, type, vim.fn.line "'[", vim.fn.line "']")
    if clear then clear() end
    -- . で繰り返したときは、覚えた位置が古いので戻さない
    if view then vim.fn.winrestview(view) end
    view = nil
    if not ok then error(err, 0) end
end

--- オペレータを作る。返す関数を expr マッピングに渡す
---@param fn    fun(type: operator.Type, first: integer, last: integer) '[ と '] に対象範囲が入った状態で呼ばれる
---@param opts? operator.Opts
---@return fun(): string
function M.create(fn, opts)
    opts = opts or {}
    return function ()
        pending = { fn = fn, opts = opts }
        view = opts.stay_cursor and vim.fn.winsaveview() or nil
        vim.o.operatorfunc = "v:lua.require'operator'._opfunc"
        return 'g@'
    end
end

local visual = { char = 'v', line = 'V', block = '\22' }

--- 既存のオペレータ (gq・= など) を、カーソルと画面を動かさないように包む
---@param keys string 対象範囲を選んだ Visual モードで押すキー (再マップしない)
---@return fun(): string
function M.stay_cursor(keys)
    return M.create(function (type)
        vim.cmd(('silent normal! `[%s`]%s'):format(visual[type], keys))
    end, { stay_cursor = true })
end

return M
