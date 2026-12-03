-- commentobj: tree-sitter ベースのコメントのテキストオブジェクト (vim-textobj-comment の置き換え)。
--
-- 'comments' / 'commentstring' ではなく、カーソル位置の言語の `comment` ノードを見るので、
-- 1 つのバッファに複数のコメント構文がある場合 (tsx の JSX 内、vue や html の <script>・<style>、
-- markdown のコードブロックなど) でも正しいコメントを選べる。injection も辿る。
-- Neovim 組み込みの vim.treesitter だけを使う (nvim-treesitter は不要)。
--
--   inner       コメントの中身 (記号を除く)。常に文字単位
--   around      記号を含むコメント。行全体を占めるなら行単位、行末や行内のコメントなら文字単位
--   around-big  around に、前後の空白 (行単位なら隣の空行) も含める
--
-- 対象の探し方 (vim-textobj-comment と同じ順):
--   1. カーソル位置のコメント
--   2. カーソル行の、カーソルより右にあるコメント (行末コメントなど)
--   3. カーソル行より下で、最も近い行全体のコメント (間にコードがあってもよい)
-- 行全体を占める単一行コメントが連続しているときは 1 つにまとめる。
--
-- プラグイン化するときは、このディレクトリを lua/commentobj/ として丸ごと移し、
-- plugin.lua を plugin/commentobj.lua にする (unitobj.nvim と同じ構成)。
local M = {}

local function line_at(buf, row)
    return vim.api.nvim_buf_get_lines(buf, row, row + 1, false)[1] or ''
end

local function is_comment_type(t)
    return t:find('comment', 1, true) ~= nil
end

-- 範囲 { start_row, start_col, end_row, end_col (排他) } (0 始まり、バイト)。
-- 空白 (改行を含む) を両端から削る。空なら nil
local function trim(buf, r)
    local sr, sc, er, ec = r[1], r[2], r[3], r[4]
    while true do
        if sr > er or (sr == er and sc >= ec) then return nil end
        local s = line_at(buf, sr):find('%S', sc + 1)
        if s and (sr < er or s - 1 < ec) then
            sc = s - 1
            break
        end
        sr, sc = sr + 1, 0
    end
    while true do
        if er < sr or (er == sr and ec <= sc) then return nil end
        local e = line_at(buf, er):sub(1, ec):find('%S%s*$')
        if e and (er > sr or e > sc) then
            ec = e
            break
        end
        er = er - 1
        ec = #line_at(buf, er)
    end
    return { sr, sc, er, ec }
end

-- ---------------------------------------------------------------------------
-- コメントノードの探索

-- (row, col) を含むコメントノードのうち、一番外側のもの。無ければ nil。
-- nvim-treesitter などの injection は、コメントの中に別の言語 (`comment` の TODO、luadoc) を
-- 入れる。カーソル位置の一番内側のノードはその言語のものになり、コメントのノードではない。
-- そのため位置を含む全ての構文木を見て、コメントの型のノードで一番大きいものを選ぶ。
local function outer_comment_at(buf, row, col)
    local ok, parser = pcall(vim.treesitter.get_parser, buf)
    if not ok or not parser then return nil end
    local best, best_size
    parser:for_each_tree(function(tree)
        local node = tree:root():descendant_for_range(row, col, row, col)
        while node do
            if is_comment_type(node:type()) then
                local sr, sc, er, ec = node:range()
                -- 位置が範囲の内側にあるものだけ (終端は排他)
                local inside = (row > sr or (row == sr and col >= sc)) and (row < er or (row == er and col < ec))
                local size = (er - sr) * 100000 + (ec - sc)
                if inside and (not best_size or size > best_size) then
                    best, best_size = { sr, sc, er, ec }, size
                end
            end
            node = node:parent()
        end
    end)
    return best
end

-- (row, col) にあるコメントの範囲。無ければ nil
local function comment_at(buf, row, col)
    local r = outer_comment_at(buf, row, col)
    if not r then return nil end
    -- 行末の改行まで含む文法がある: 前の行の末尾までに直す
    if r[4] == 0 and r[3] > r[1] then
        r[3] = r[3] - 1
        r[4] = #line_at(buf, r[3])
    end
    return r
end

-- コメントの前後が空白だけか (その行をコメントだけが占めているか)
local function is_full_line(buf, r)
    return line_at(buf, r[1]):sub(1, r[2]):match('^%s*$') ~= nil
        and line_at(buf, r[3]):sub(r[4] + 1):match('^%s*$') ~= nil
end

-- row の行全体を占めるコメント (無ければ nil)
local function full_line_comment_at(buf, row)
    local s = line_at(buf, row):find('%S')
    if not s then return nil end
    local r = comment_at(buf, row, s - 1)
    if r and r[1] == row and r[2] == s - 1 and is_full_line(buf, r) then return r end
    return nil
end

local function find_comment(buf, row, col)
    local r = comment_at(buf, row, col)
    if r then return r end

    -- カーソルより右の行末・行内コメント
    local len = #line_at(buf, row)
    for c = col + 1, len - 1 do
        r = comment_at(buf, row, c)
        if r and r[1] == row then return r end
    end

    -- 下にある最も近い行全体のコメント (間にコードや空行があってもよい)。
    -- テキストオブジェクトは前方 (カーソルより後ろ) を探すのが一般的 (引用符の `i"`、mini.ai、
    -- targets.vim など)。vim-textobj-comment は上方向だったが、ここでは下方向にしている
    for rr = row + 1, vim.api.nvim_buf_line_count(buf) - 1 do
        r = full_line_comment_at(buf, rr)
        if r then return r end
    end
    return nil
end

-- 行全体を占める単一行コメントが連続していたら 1 つにまとめる
local function merge_lines(buf, r)
    if r[1] ~= r[3] or not is_full_line(buf, r) then return r end
    local function single(c) return c and c[1] == c[3] and c or nil end
    local row = r[1] - 1
    while row >= 0 do
        local c = single(full_line_comment_at(buf, row))
        if not c then break end
        r[1], r[2] = c[1], c[2]
        row = row - 1
    end
    row = r[3] + 1
    local last = vim.api.nvim_buf_line_count(buf) - 1
    while row <= last do
        local c = single(full_line_comment_at(buf, row))
        if not c then break end
        r[3], r[4] = c[3], c[4]
        row = row + 1
    end
    return r
end

-- ---------------------------------------------------------------------------
-- コメント記号 (inner で取り除くもの)

local BUILTIN_OPEN = {
    '///', '//!', '/**', '/*!', '//', '/*', '<!--', '{-', '(*', '--[==[', '--[[', '"""', "'''",
    '--', '#', ';', '%', '"', "'", '!', 'REM',
}
local BUILTIN_CLOSE = { '*/', '-->', '-}', '*)', ']==]', ']]', '"""', "'''" }

local function by_length(a, b) return #a > #b end

-- 'comments' と 'commentstring' はバッファ全体の値で、位置の言語とは限らない。
-- そのため記号の候補を増やすだけに使い、どれを取り除くかはコメントの文字列で決める
local function delimiters()
    local open, close, seen = {}, {}, {}
    local function add(list, s)
        if s and s ~= '' and not seen[list][s] then
            seen[list][s] = true
            list[#list + 1] = s
        end
    end
    seen[open], seen[close] = {}, {}
    for _, s in ipairs(BUILTIN_OPEN) do add(open, s) end
    for _, s in ipairs(BUILTIN_CLOSE) do add(close, s) end
    for _, item in ipairs(vim.split(vim.bo.comments, ',', { trimempty = true })) do
        local flags, str = item:match('^([^:]*):(.*)$')
        if str and not flags:find('f') then
            add(flags:find('e') and close or open, str)
        end
    end
    local l, r = vim.bo.commentstring:match('^(.-)%%s(.*)$')
    if l then
        add(open, vim.trim(l))
        add(close, vim.trim(r))
    end
    table.sort(open, by_length)
    table.sort(close, by_length)
    return open, close
end

local function inner_range(buf, r)
    local sr, sc, er, ec = r[1], r[2], r[3], r[4]
    local open, close = delimiters()
    local head = line_at(buf, sr):sub(sc + 1)
    for _, s in ipairs(open) do
        if head:sub(1, #s) == s then
            sc = sc + #s
            break
        end
    end
    local tail = line_at(buf, er):sub(1, ec)
    for _, s in ipairs(close) do
        if #tail >= #s and tail:sub(-#s) == s and (er > sr or ec - #s > sc) then
            ec = ec - #s
            break
        end
    end
    return trim(buf, { sr, sc, er, ec })
end

-- ---------------------------------------------------------------------------
-- 選択範囲

local function is_blank(buf, row)
    return row >= 0 and row < vim.api.nvim_buf_line_count(buf) and line_at(buf, row):match('^%s*$') ~= nil
end

-- `ap` と同じく、後ろの空行を含める。無ければ前の空行を含める
local function absorb_blank_lines(buf, sel)
    local er = sel[3]
    while is_blank(buf, er + 1) do er = er + 1 end
    if er == sel[3] then
        local sr = sel[1]
        while is_blank(buf, sr - 1) do sr = sr - 1 end
        sel[1] = sr
    else
        sel[3] = er
    end
    sel[4] = #line_at(buf, sel[3])
end

local function around_selection(buf, r, big)
    if is_full_line(buf, r) then
        local sel = { r[1], 0, r[3], #line_at(buf, r[3]), mode = 'V' }
        if big then absorb_blank_lines(buf, sel) end
        return sel
    end
    local sr, sc, er, ec = r[1], r[2], r[3], r[4]
    if big then
        if line_at(buf, er):sub(ec + 1):match('^%s*$') then
            -- 行末コメント: 前の空白を含める
            sc = #line_at(buf, sr):sub(1, sc):gsub('%s+$', '')
        else
            ec = ec + #line_at(buf, er):sub(ec + 1):match('^%s*')
        end
    end
    return { sr, sc, er, ec, mode = 'v' }
end

local function select(buf, sel)
    local mode = vim.api.nvim_get_mode().mode
    if mode ~= sel.mode then
        vim.cmd.normal { sel.mode, bang = true }
    end
    local er, ec = sel[3], sel[4] - 1
    if sel.mode == 'V' then
        ec = 0
    elseif ec < 0 then
        -- 改行で終わる範囲: 前の行の末尾まで
        er = math.max(er - 1, sel[1])
        ec = math.max(#line_at(buf, er) - 1, 0)
    else
        ec = ec + vim.str_utf_start(line_at(buf, er), ec + 1)
    end
    vim.api.nvim_win_set_cursor(0, { sel[1] + 1, sel[2] })
    vim.cmd.normal { 'o', bang = true }
    vim.api.nvim_win_set_cursor(0, { er + 1, ec })
end

--- カーソル位置のコメントを選ぶ。visual か operator-pending のマッピングから呼ぶ
---@param kind 'inner'|'around'|'around-big'
function M.select(kind)
    local buf = vim.api.nvim_get_current_buf()
    local cur = vim.api.nvim_win_get_cursor(0)
    -- injection を含めて構文木を最新にしておく (parser が無ければ何も選ばない)
    local ok, parser = pcall(vim.treesitter.get_parser, buf)
    if ok and parser then parser:parse(true) end
    local r = ok and parser and find_comment(buf, cur[1] - 1, cur[2]) or nil
    local sel
    if r then
        r = merge_lines(buf, r)
        if kind == 'inner' then
            local ir = inner_range(buf, r)
            sel = ir and { ir[1], ir[2], ir[3], ir[4], mode = 'v' }
        else
            sel = around_selection(buf, r, kind == 'around-big')
        end
    end
    if not sel then
        -- 保留中のオペレータを取り消す
        if not vim.fn.mode():match('^[vV\22]') then
            vim.cmd.normal { vim.keycode '<Esc>', bang = true }
        end
        return
    end
    select(buf, sel)
end

return M
