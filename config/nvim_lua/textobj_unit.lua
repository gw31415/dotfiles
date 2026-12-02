-- treesitter による「構文単位」テキストオブジェクト iu / au
--
-- カーソル位置を含む、いちばん内側の意味のある構文単位 (関数・if・ループ・ブロック・
-- テーブル・引数リスト・文字列など) を選ぶ。au は単位全体、iu はその中身 (if なら then 節、
-- 関数なら本体、括弧ものなら括弧の内側)。
-- visual モードで繰り返すと、今の選択を真に含む一段外側の単位へ広がる。count も効く。
-- iu で選んだ中身に au を押すとその単位の全体、au で選んだ全体に iu を押すとその中身になる。
-- injection (TOML の lua_* など) では内側の言語の木から順に、外側の言語の木へとさかのぼる。
-- パーサは Neovim 標準の runtimepath (parser/*.so) から読む。無い言語では何もしない。
-- 行単位の au は ap と同じく前後の空行を含める。表に無い構文ではカーソル位置の主なノードを選ぶ
-- (どちらも David-Kunz/treesitter-unit に倣った)。
local M = {}

-- 単位として扱うノード型
local UNIT_TYPES = {}
for _, t in ipairs {
    -- 関数
    'function_declaration', 'function_definition', 'function_item', 'function_expression',
    'function', 'method_definition', 'method_declaration', 'func_literal',
    'arrow_function', 'closure_expression', 'lambda', 'generator_function_declaration',
    -- 条件分岐
    'if_statement', 'if_expression', 'elseif_statement', 'else_statement', 'elif_clause',
    'else_clause', 'match_expression', 'match_arm', 'switch_statement', 'switch_case',
    'switch_default', 'expression_switch_statement', 'type_switch_statement',
    'expression_case', 'type_case', 'default_case', 'case_clause', 'case_statement',
    'try_statement', 'catch_clause', 'finally_clause', 'except_clause', 'with_statement',
    'conditional_expression', 'ternary_expression',
    -- ループ
    'for_statement', 'for_in_statement', 'for_expression', 'while_statement',
    'while_expression', 'loop_expression', 'repeat_statement', 'do_statement',
    'for_loop', 'while_loop',
    -- 型・モジュール
    'class_definition', 'class_declaration', 'class', 'struct_item', 'enum_item',
    'union_item', 'impl_item', 'trait_item', 'mod_item', 'interface_declaration',
    'type_spec', 'enum_declaration',
    -- ブロック
    'block', 'statement_block', 'compound_statement', 'unsafe_block', 'async_block',
    -- テーブル・コレクション
    'table_constructor', 'table', 'table_array_element', 'inline_table', 'array',
    'object', 'dictionary', 'list', 'tuple', 'set', 'composite_literal', 'literal_value',
    'array_expression', 'tuple_expression', 'struct_expression',
    'field_initializer_list', 'list_comprehension', 'dictionary_comprehension',
    'set_comprehension', 'generator_expression', 'object_pattern', 'array_pattern',
    'dictionary_expression', 'list_expression',
    -- 引数・引数リスト
    'arguments', 'argument_list', 'parameters', 'parameter_list', 'formal_parameters',
    'type_arguments', 'type_parameters', 'lambda_parameters', 'closure_parameters',
    'parenthesized_expression',
    -- 文字列
    'string', 'string_literal', 'raw_string_literal', 'interpreted_string_literal',
    'template_string', 'quoted_string',
    -- JSX
    'jsx_element', 'jsx_self_closing_element',
} do
    UNIT_TYPES[t] = true
end

-- 親の本体として現れるときは単位にしない (親を選ぶ)
local BODY_TYPES = {}
for _, t in ipairs {
    'block', 'statement_block', 'compound_statement', 'declaration_list',
    'field_declaration_list', 'enum_variant_list', 'class_body', 'match_block',
    'literal_value', 'object_type', 'interface_body', 'body',
} do
    BODY_TYPES[t] = true
end

-- 本体を指すフィールド名 (優先順)
local BODY_FIELDS = { 'body', 'consequence', 'block', 'content' }

-- 中身を囲む区切り (開き → 閉じ)
local OPEN = {
    ['('] = ')', ['['] = ']', ['{'] = '}', ['<'] = '>', ['[['] = ']]', ['|'] = '|',
    ['"'] = '"', ["'"] = "'", ['`'] = '`', string_start = 'string_end',
}

local function line_at(buf, row)
    return vim.api.nvim_buf_get_lines(buf, row, row + 1, false)[1] or ''
end

-- 範囲 { 開始行, 開始列, 終了行, 終了列(含まない) } (0 始まり, byte) の
-- 両端の空白 (改行含む) を削る。空になれば nil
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

local function range_of(node)
    local sr, sc, er, ec = node:range()
    return { sr, sc, er, ec }
end

-- 行の col 以降が空白か、空白に続くコメントだけか
local function only_trailing(buf, row, col)
    local rest = line_at(buf, row):sub(col + 1)
    local s = rest:find('%S')
    if not s then return true end
    local ok, node = pcall(vim.treesitter.get_node, {
        bufnr = buf, pos = { row, col + s - 1 }, ignore_injections = false,
    })
    return ok and node ~= nil and node:type():find('comment') ~= nil
end

-- 選択として扱える形にする。行頭の非空白から行末 (後ろのコメントは無視) までなら行単位。
-- au は 1 行に収まるものなら文字単位のまま (その行の中で貼り直せるように)
local function to_selection(buf, r, kind)
    r = r and trim(buf, r)
    if not r then return nil end
    local sr, sc, er, ec = r[1], r[2], r[3], r[4]
    local head = line_at(buf, sr):sub(1, sc):match('^%s*$') ~= nil
    if head and only_trailing(buf, er, ec) and (kind == 'inner' or sr ~= er) then
        return { sr, 0, er, #line_at(buf, er), mode = 'V' }
    end
    return { sr, sc, er, ec, mode = 'v' }
end

local function body_of(node)
    for _, f in ipairs(BODY_FIELDS) do
        local c = node:field(f)[1]
        if c then return c end
    end
    -- else_clause など: 本体がフィールド名を持たない
    local n = node:named_child_count()
    if n > 0 then
        local last = node:named_child(n - 1)
        if last and BODY_TYPES[last:type()] then return last end
    end
    return nil
end

-- 括弧で囲まれていれば、その内側
local function bracket_inner(node)
    local n = node:child_count()
    local first = node:child(0)
    if n < 2 or not first then return nil end
    local close = OPEN[first:type()]
    if not close then return nil end
    local _, _, fr, fc = first:range()
    local last = node:child(n - 1)
    if last and last:type() == close then
        local lr, lc = last:range()
        return { fr, fc, lr, lc }
    end
    -- TOML の [table] のような見出し: 閉じ括弧の後ろから最後まで
    for i = 1, n - 1 do
        local c = node:child(i)
        if c and c:type() == close then
            local _, _, cr, cc = c:range()
            local _, _, er, ec = node:range()
            return { cr, cc, er, ec }
        end
    end
    return nil
end

local function is_comment(node)
    return node:type():find('comment') ~= nil
end

-- 中身の範囲
local function inner_range(buf, node)
    local body = body_of(node)
    if body then
        local r = bracket_inner(body)
        if r then return r end
        -- 括弧の無い本体 (Lua・Python・Vim script): 前後の区切り (then/do/:/end/else など) の間。
        -- 本体の後ろに付いたコメントも中身に含める
        local r0 = range_of(body)
        local prev = body:prev_sibling()
        if prev then
            local _, _, pr, pc = prev:range()
            r0[1], r0[2] = pr, pc
        end
        local next = body:next_sibling()
        while next and is_comment(next) do next = next:next_sibling() end
        if next then
            r0[3], r0[4] = next:range()
        end
        return r0
    end
    local r = bracket_inner(node)
    if r then return r end
    if node:named_child_count() == 0 and node:type():find('string') then
        -- 子を持たない文字列 (TOML など) は引用符を文字で剥がす
        local text = vim.treesitter.get_node_text(node, buf)
        local prefix = text:match('^%a*#*[\'"`]+')
        local suffix = text:match('[\'"`]+#*$')
        if prefix and suffix and #prefix + #suffix <= #text then
            local r1 = range_of(node)
            return { r1[1], r1[2] + #prefix, r1[3], r1[4] - #suffix }
        end
    end
    return nil
end

local function is_unit(node)
    local t = node:type()
    if not UNIT_TYPES[t] then return false end
    if BODY_TYPES[t] then
        local parent = node:parent()
        if parent and UNIT_TYPES[parent:type()] then return false end
    end
    return true
end

local function get_parser(buf)
    local ok, parser = pcall(vim.treesitter.get_parser, buf, nil, { error = false })
    return ok and parser or nil
end

local function same_range(a, b)
    local a1, a2, a3, a4 = a:range()
    local b1, b2, b3, b4 = b:range()
    return a1 == b1 and a2 == b2 and a3 == b3 and a4 == b4
end

-- treesitter-unit (David-Kunz/treesitter-unit) の get_main_node と同じ考え方:
-- 同じ範囲の包みノード (expression_statement など) を上り、葉 (識別子など) なら
-- 同じ位置から始まる親 (呼び出し式など) まで上る。根は単位にしない
local function main_node(ltree, q)
    local node = ltree:named_node_for_range(q, { ignore_injections = true })
    if not node then return nil end
    local function climb_same()
        local parent = node:parent()
        while parent and parent:parent() and same_range(parent, node) do
            node, parent = parent, parent:parent()
        end
    end
    climb_same()
    if node:named_child_count() == 0 then
        local sr, sc = node:start()
        local parent = node:parent()
        while parent and parent:parent() do
            local pr, pc = parent:start()
            if pr ~= sr or pc ~= sc then break end
            node = parent
            climb_same()
            parent = node:parent()
        end
    end
    if not node:parent() then return nil end
    return node
end

-- pos を含む単位を、内側から外側へ列挙する (injection を外側の言語へさかのぼる)
local function collect_units(buf, pos)
    local parser = get_parser(buf)
    if not parser then return {} end
    local row, col = pos[1], pos[2]
    -- カーソル行を injection 込みで解析しておく (ハイライタが止まっていて木が古くても動くように)
    pcall(parser.parse, parser, { row, row + 1 })

    local q = { row, col, row, col }
    local ltree = parser:language_for_range(q)
    local units, seen = {}, {}
    while ltree do
        local node = ltree:named_node_for_range(q, { ignore_injections = true })
        while node do
            if is_unit(node) then
                local key = table.concat(range_of(node), ',')
                if not seen[key] then
                    seen[key] = true
                    table.insert(units, node)
                end
            end
            node = node:parent()
        end
        ltree = ltree:parent()
    end
    if #units == 0 then
        -- 表に無い言語・構文 (CSS の規則、Markdown など) では、treesitter-unit と同じく
        -- カーソル位置から始まる「主なノード」を単位とする
        local main = main_node(parser:language_for_range(q), q)
        if main then table.insert(units, main) end
    end
    return units
end

local function cmp(a1, a2, b1, b2)
    if a1 ~= b1 then return a1 < b1 and -1 or 1 end
    if a2 ~= b2 then return a2 < b2 and -1 or 1 end
    return 0
end

-- a が b を含み、かつ同じでない
local function strictly_contains(a, b)
    local s = cmp(a[1], a[2], b[1], b[2])
    local e = cmp(a[3], a[4], b[3], b[4])
    return s <= 0 and e >= 0 and (s ~= 0 or e ~= 0)
end

-- 今の visual 選択 (終了列は含まない形)
local function current_visual(buf)
    local mode = vim.fn.mode()
    local v, c = vim.fn.getpos 'v', vim.fn.getpos '.'
    local s, e = v, c
    if cmp(v[2], v[3], c[2], c[3]) > 0 then s, e = c, v end
    local sr, sc, er, ec = s[2] - 1, s[3] - 1, e[2] - 1, e[3] - 1
    if mode == 'V' then
        return { sr, 0, er, #line_at(buf, er) }, false
    end
    -- e は含む位置なので、その文字の終わりまで
    local l = line_at(buf, er)
    local len = #l > 0 and vim.str_utf_end(l, math.min(ec + 1, #l)) + 1 or 0
    return { sr, sc, er, math.min(ec + len, #l) }, sr == er and sc == ec
end

local function select(buf, sel)
    local mode = vim.api.nvim_get_mode().mode
    if mode ~= sel.mode then
        vim.cmd.normal { sel.mode, bang = true }
    end
    local er, ec = sel[3], sel[4] - 1
    if sel.mode == 'V' then
        -- 行単位なら列は関係ない (末尾が空行のときもその行まで)
        ec = 0
    elseif ec < 0 then
        -- 行末の改行を含む範囲: 前の行の末尾まで
        er = math.max(er - 1, sel[1])
        ec = math.max(#line_at(buf, er) - 1, 0)
    else
        local l = line_at(buf, er)
        ec = ec + vim.str_utf_start(l, ec + 1)
    end
    vim.api.nvim_win_set_cursor(0, { sel[1] + 1, sel[2] })
    vim.cmd.normal { 'o', bang = true }
    vim.api.nvim_win_set_cursor(0, { er + 1, ec })
end

local function is_blank(buf, row)
    return row >= 0 and row < vim.api.nvim_buf_line_count(buf) and line_at(buf, row):match('^%s*$') ~= nil
end

-- 行単位の au は、ap と同じく後ろの空行まで含める。後ろに無ければ前の空行を含める
-- (treesitter-unit の outer と同じ。dau で区切りの空行も一緒に消える)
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

-- 直前に visual で選んだもの (同じキーの繰り返しかを見分ける)
local last

---@param kind 'inner'|'around'
function M.select(kind)
    local buf = vim.api.nvim_get_current_buf()
    local count = vim.v.count1
    local visual = vim.fn.mode():match('^[vV\22]') ~= nil

    local base, collapsed
    if visual then
        base, collapsed = current_visual(buf)
    end
    local pos
    if base then
        -- 行単位の選択は行頭が空白なので、最初の非空白から探す
        local s = line_at(buf, base[1]):find('%S', base[2] + 1)
        pos = { base[1], s and s - 1 or base[2] }
    else
        local c = vim.api.nvim_win_get_cursor(0)
        pos = { c[1] - 1, c[2] }
    end

    local units = collect_units(buf, pos)
    local function sel_of(node, k)
        local sel = to_selection(buf, k == 'inner' and inner_range(buf, node) or range_of(node), k)
        if sel and k == 'around' and sel.mode == 'V' then absorb_blank_lines(buf, sel) end
        return sel
    end
    local function same(a, b)
        return a[1] == b[1] and a[2] == b[2] and a[3] == b[3] and a[4] == b[4]
    end

    local chosen
    -- 同じ単位の中で切り替える: iu で選んだ中身に au → その全体、au で選んだ全体に iu → その中身
    -- (直前に同じキーで選んだ範囲のままなら、切り替えずに外側へ広げる)
    local repeated = last and last.buf == buf and last.kind == kind and base and same(last.sel, base)
    if base and not collapsed and not repeated then
        local other = kind == 'inner' and 'around' or 'inner'
        for _, node in ipairs(units) do
            local cur = sel_of(node, other)
            if cur and same(cur, base) then
                local sel = sel_of(node, kind)
                if sel and not same(sel, base) then chosen = sel end
                break
            end
        end
    end

    -- 同じキーの繰り返しは、今の選択を真に含む一段外側へ
    if not chosen then
        for _, node in ipairs(units) do
            local sel = sel_of(node, kind)
            if sel then
                if not base or collapsed or strictly_contains({ sel[1], sel[2], sel[3], sel[4] }, base) then
                    count = count - 1
                end
                if count == 0 then
                    chosen = sel
                    break
                end
            end
        end
    end

    if not chosen then
        if not visual then
            -- operator を取り消す
            vim.cmd.normal { vim.keycode '<Esc>', bang = true }
        end
        return
    end
    select(buf, chosen)
    last = visual and { buf = buf, kind = kind, sel = chosen } or nil
end

function M.setup()
    vim.keymap.set({ 'x', 'o' }, 'iu', function () M.select 'inner' end, {
        desc = 'Inner of the syntactic unit (treesitter)',
    })
    vim.keymap.set({ 'x', 'o' }, 'au', function () M.select 'around' end, {
        desc = 'Around the syntactic unit (treesitter)',
    })
end

return M
