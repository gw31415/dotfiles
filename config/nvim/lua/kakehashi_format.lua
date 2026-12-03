-- kakehashi の整形結果を、変わった行だけの書き換えに分けて適用する。
--
-- kakehashi は整形範囲 (注入された言語の領域など) を 1 つの TextEdit でまるごと置き換えて返す。
-- vim.lsp.util.apply_text_edits にそのまま渡すと、変わっていない行の extmark
-- (診断・semantic tokens の色・折りたたみ・インデントガイド等) が範囲の端へ寄せられ、画面がずれる。
-- そこで編集を一時バッファで適用して新しい全文を作り、元との行差分だけを nvim_buf_set_lines で書き戻す。

local M = {}

local NAME = 'kakehashi'

---@param bufnr integer
---@param method string
local function get_client(bufnr, method)
    return vim.lsp.get_clients({ bufnr = bufnr, name = NAME, method = method })[1]
end

---@param bufnr integer
---@param edits lsp.TextEdit[]
---@param encoding string
local function apply_minimal(bufnr, edits, encoding)
    if not edits or #edits == 0 then return end
    local old = vim.api.nvim_buf_get_lines(bufnr, 0, -1, true)

    local tmp = vim.api.nvim_create_buf(false, true)
    vim.api.nvim_buf_set_lines(tmp, 0, -1, true, old)
    vim.lsp.util.apply_text_edits(edits, tmp, encoding)
    local new = vim.api.nvim_buf_get_lines(tmp, 0, -1, true)
    vim.api.nvim_buf_delete(tmp, { force = true })

    local hunks = vim.text.diff(table.concat(old, '\n') .. '\n', table.concat(new, '\n') .. '\n', {
        result_type = 'indices',
        algorithm = 'histogram',
    }) --[[@as integer[][] ]]
    -- 後ろから書き換えれば、前の hunk の行番号がずれない
    for i = #hunks, 1, -1 do
        local a_start, a_count, b_start, b_count = unpack(hunks[i])
        -- 挿入 (a_count == 0) の a_start は「この行の後ろ」を指す
        local first = a_count == 0 and a_start or a_start - 1
        vim.api.nvim_buf_set_lines(bufnr, first, first + a_count, true,
            vim.list_slice(new, b_start, b_start + b_count - 1))
    end
end

---@param bufnr integer
---@param range? { [1]: integer, [2]: integer } 1 始まりの開始行と終了行 (両端を含む)。nil ならバッファ全体
---@return lsp.Client? client
---@return table? params
local function make_request(bufnr, range)
    local method = range and 'textDocument/rangeFormatting' or 'textDocument/formatting'
    local client = get_client(bufnr, method)
    if not client then return nil end
    local params = vim.lsp.util.make_formatting_params()
    params.textDocument = vim.lsp.util.make_text_document_params(bufnr)
    if range then
        params.range = {
            start = { line = range[1] - 1, character = 0 },
            ['end'] = { line = range[2], character = 0 },
        }
    end
    return client, params
end

--- 整形する。async ならその間にバッファが変わっていれば結果を捨てる
---@param opts? { bufnr?: integer, range?: { [1]: integer, [2]: integer }, async?: boolean, timeout_ms?: integer }
function M.format(opts)
    opts = opts or {}
    local bufnr = opts.bufnr or vim.api.nvim_get_current_buf()
    local client, params = make_request(bufnr, opts.range)
    if not client then
        vim.notify(NAME .. ' is not attached or cannot format', vim.log.levels.WARN)
        return false
    end
    local method = opts.range and 'textDocument/rangeFormatting' or 'textDocument/formatting'
    if opts.async then
        local tick = vim.b[bufnr].changedtick
        client:request(method, params, function (err, result)
            if err then return vim.notify(err.message, vim.log.levels.WARN) end
            if not vim.api.nvim_buf_is_valid(bufnr) or vim.b[bufnr].changedtick ~= tick then return end
            apply_minimal(bufnr, result, client.offset_encoding)
        end, bufnr)
        return true
    end
    local res, err = client:request_sync(method, params, opts.timeout_ms or 3000, bufnr)
    if not res or res.err then
        vim.notify(err or res.err.message, vim.log.levels.WARN)
        return false
    end
    apply_minimal(bufnr, res.result, client.offset_encoding)
    return true
end

--- 'formatexpr' 用。kakehashi が範囲整形できないときは組み込みの文章整形に任せる
function M.formatexpr()
    -- 挿入中に textwidth を越えたときも呼ばれる。そこは組み込みの自動折り返しに任せる
    if vim.fn.mode():match '^[iR]' then return 1 end
    local bufnr = vim.api.nvim_get_current_buf()
    if not get_client(bufnr, 'textDocument/rangeFormatting') then return 1 end
    local first = vim.v.lnum
    M.format { bufnr = bufnr, range = { first, first + vim.v.count - 1 } }
    return 0
end

return M
