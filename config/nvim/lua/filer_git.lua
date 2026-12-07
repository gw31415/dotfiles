-- goda-filer の gitstatus: (変更の一覧) のバッファで、行の頭の状態2文字 (XY。空きは .) を書き換える
-- オペレータ。< でステージ、> でステージを外す (GinStatus の <<・>> と同じ向き)。
-- 書き換えるのは文字だけで、保存 (:w) したときに goda-filer が git を動かす。行は動かない。
-- 割り当ては after/ftplugin/goda_filer.lua (gitstatus: のバッファだけ)。
local M = {}

local function letter(c)
    return c ~= '.' and c ~= '?'
end

local function conflict(x, y)
    return x == 'U' or y == 'U' or (x == 'A' and y == 'A') or (x == 'D' and y == 'D')
end

-- ステージした後の2文字。変わらなければ nil。
local function staged(x, y)
    if x == '?' and y == '?' then return 'A.' end
    if conflict(x, y) then return 'M.' end
    if y == '.' then return nil end
    -- .M → M.、MM → M. (残りもステージする)
    return (letter(x) and x or y) .. '.'
end

-- ステージを外した後の2文字。変わらなければ nil。
local function unstaged(x, y)
    if not letter(x) or conflict(x, y) then return nil end
    -- 新しく足したファイルは、外すと未追跡に戻る (一覧で ?? と出るのと同じ文字にする)
    if x == 'A' and y ~= 'D' then return '??' end
    -- M. → .M、MM → .M
    if y == '.' then
        y = (x == 'M' or x == 'D' or x == 'T') and x or '.'
    end
    return '.' .. y
end

-- first から last の行 (ディレクトリの行は中の行も) の文字を fn で書き換える。
local function apply(fn, first, last)
    local lines = vim.api.nvim_buf_get_lines(0, 0, -1, false)
    local function parse(l)
        local ws, id, label = (l or ''):match('^(%s*)/(%d+) ?(.*)$')
        return ws, id, label
    end
    -- 範囲の最後がディレクトリなら、その中の行まで広げる
    local i = first
    while i <= last do
        local ws, id, label = parse(lines[i])
        if id and label == '' then
            local j = i + 1
            while j <= #lines do
                local cws, cid = parse(lines[j])
                if not cid or #cws <= #ws then break end
                j = j + 1
            end
            last = math.max(last, j - 1)
        end
        i = i + 1
    end
    for lnum = first, last do
        local ws, id, label = parse(lines[lnum])
        if id and #label == 2 then
            local new = fn(label:sub(1, 1), label:sub(2, 2))
            if new and new ~= label then
                vim.api.nvim_buf_set_lines(0, lnum - 1, lnum, false, { ('%s/%s %s'):format(ws, id, new) })
            end
        end
    end
end

local op = require 'operator'

M.stage = op.create(function (_, first, last) apply(staged, first, last) end, { stay_cursor = true })
M.unstage = op.create(function (_, first, last) apply(unstaged, first, last) end, { stay_cursor = true })

-- buf が gitstatus: のファイラか。
function M.is_git(buf)
    local st = require 'goda_filer'.bufs[buf]
    return st ~= nil and st.root ~= nil and st.root.labeled and (st.spec or ''):match('^gitstatus:') ~= nil
end

return M
