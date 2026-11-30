-- `:` の補完候補を Neovim 標準のコマンドライン補完 (getcompletion(..., 'cmdline')) から返す、
-- Neovim 内で動く LSP サーバ。laser.nvim は LSP の補完しか扱わないため、laser の `:` 補完
-- (scratch バッファ untitled://laser-cmdline/vim) にこのサーバを付けて候補源にする。
-- vimls と違い、ユーザー定義コマンドや、引数位置でのコマンドごとの候補
-- (ファイル、オプション名と値、ハイライト名、ヘルプタグなど) も出る。
-- 選んだ候補のヘルプ (`:h` の該当箇所) は completionItem/resolve で返し、laser の
-- preview に出す。
local M = {}

M.name = 'cmdline'

-- ヘルプ ------------------------------------------------------------------

-- runtimepath の doc/tags から作る タグ → ヘルプファイル の表。プラグインの遅延読み込みで
-- doc/tags が増えたら作り直す。
local tags_key, tags = nil, {}
-- ヘルプファイルの中身 (ファイル → 行)
local help_lines = {}
local function help_file(tag)
    local files = vim.api.nvim_get_runtime_file('doc/tags', true)
    local key = table.concat(files, '\n')
    if key ~= tags_key then
        tags_key, tags, help_lines = key, {}, {}
        for _, path in ipairs(files) do
            local dir = vim.fs.dirname(path)
            local ok, lines = pcall(vim.fn.readfile, path)
            for _, line in ipairs(ok and lines or {}) do
                local name, file = line:match '^([^\t]+)\t([^\t]+)\t'
                if name and not tags[name] then
                    tags[name] = dir .. '/' .. file
                end
            end
        end
    end
    return tags[tag]
end

-- タグを定義する行 (`*tag*`) は本文の区切りとして扱う
local function defines_tag(line)
    return line:find '%*[^%s*|]+%*%s*$' ~= nil or line:find '^%*[^%s*|]+%*' ~= nil
end
local function only_tags(line)
    return line:gsub('%*[^%s*|]+%*', ''):match '^%s*$' ~= nil
end

local MAX_LINES = 40

-- タグの項の本文。タグの行から、次の項のタグか区切り線の手前まで。
---@return string?
local function help_text(tag)
    local file = help_file(tag)
    if not file then
        return nil
    end
    local lines = help_lines[file]
    if not lines then
        local ok
        ok, lines = pcall(vim.fn.readfile, file)
        if not ok then
            return nil
        end
        help_lines[file] = lines
    end
    local needle = '*' .. tag .. '*'
    local first
    for i, line in ipairs(lines) do
        if line:find(needle, 1, true) then
            first = i
            break
        end
    end
    if not first then
        return nil
    end
    local out = {}
    local i = first
    -- 項の頭にあるタグだけの行は飛ばす (本文の1行目にタグがある項はそのまま残す)
    while lines[i] and only_tags(lines[i]) do
        i = i + 1
    end
    while lines[i] and #out < MAX_LINES do
        local line = lines[i]
        if #out > 0 and (defines_tag(line) or line:match '^[=-]+$') then
            break
        end
        out[#out + 1] = line
        i = i + 1
    end
    while #out > 0 and out[#out]:match '^%s*$' do
        out[#out] = nil
    end
    if #out == 0 then
        return nil
    end
    -- ヘルプは tabstop=8 で揃えてあるが、preview (markdown) は tabstop が違うので空白に展開する
    for k, line in ipairs(out) do
        local expanded = ''
        for text, tab in line:gmatch '([^\t]*)(\t?)' do
            expanded = expanded .. text
            if tab ~= '' then
                expanded = expanded .. (' '):rep(8 - vim.fn.strdisplaywidth(expanded) % 8)
            end
        end
        out[k] = expanded
    end
    return table.concat(out, '\n')
end

local SET_COMMANDS = { se = true, set = true, setl = true, setlocal = true, setg = true, setglobal = true }

-- 候補のヘルプタグの候補。入力のどの位置の候補かで探す順を変える。
---@param before string 候補を出したときのカーソルより前
---@param word   string 候補
---@return string[]
local function tag_candidates(before, word)
    local prefix = before:match '^(.*%s)' or ''
    if prefix:match '^[%s:]*$' then
        -- コマンド名
        return { ':' .. word }
    end
    local cmd = prefix:match '^[%s:]*[^%s]-(%a+)!?%s'
    local option = word:gsub('=$', '')
    if cmd and SET_COMMANDS[cmd] then
        -- 値の位置 (`set ft=l`) ではオプションのヘルプを出す
        local name = before:sub(#prefix + 1):match '^(%w+)[-+^]?='
        if name then
            return { "'" .. name .. "'" }
        end
        return { "'" .. option .. "'", "'" .. option:gsub('^no', '') .. "'", option }
    end
    return { word, (word:gsub('%($', '()')), "'" .. word .. "'", ':' .. word }
end

---@param item lsp.CompletionItem
---@return lsp.CompletionItem
local function resolve(item)
    local data = item.data or {}
    for _, tag in ipairs(data.tags or {}) do
        local text = help_text(tag)
        if text then
            -- help のコードブロックにして、preview (markdown) の中で vimdoc としてハイライトさせる
            item.documentation = { kind = 'markdown', value = '```help\n' .. text .. '\n```' }
            return item
        end
    end
    -- ヘルプの無いユーザー定義コマンドは定義を出す
    if data.command then
        local def = vim.api.nvim_get_commands({})[item.label]
        if def and def.definition and def.definition ~= '' then
            item.detail = def.definition
        end
    end
    return item
end

-- 補完 --------------------------------------------------------------------

---@param before string コマンドラインのカーソルより前
---@return lsp.CompletionItem[]
local function items_for(before)
    local ok, words = pcall(vim.fn.getcompletion, before, 'cmdline')
    if not ok then
        return {}
    end
    local col = #before
    -- 候補が置き換えるのは最後の単語の中の、候補の先頭と一致する最長の末尾
    -- (`e ~/.co` → `~/.co`、`set ft=l` → `l`)。一致しなければカーソル位置に挿入する。
    local word_start = (before:match '^.*()%s' or 0) + 1
    local is_command = before:sub(1, word_start - 1):match '^[%s:]*$' ~= nil
    local items = {}
    for i, word in ipairs(words) do
        local lower = word:lower()
        local start = col
        for j = word_start, col do
            if vim.startswith(lower, before:sub(j):lower()) then
                start = j - 1
                break
            end
        end
        items[i] = {
            label = word,
            -- getcompletion の並び順を保つ
            sortText = ('%06d'):format(i),
            textEdit = {
                newText = word,
                range = {
                    start = { line = 0, character = start },
                    ['end'] = { line = 0, character = col }
                }
            },
            -- ヘルプは選ばれたときに completionItem/resolve で引く
            data = { tags = tag_candidates(before, word), command = is_command or nil }
        }
    end
    return items
end

---@param dispatchers vim.lsp.rpc.Dispatchers
---@return vim.lsp.rpc.PublicClient
local function server(dispatchers)
    local closing = false
    local request_id = 0
    local handlers = {
        initialize = function ()
            return {
                capabilities = {
                    completionProvider = { resolveProvider = true },
                    positionEncoding = 'utf-8',
                    -- 本文はバッファから直接読むので同期は不要
                    textDocumentSync = 0
                },
                serverInfo = { name = M.name }
            }
        end,
        ['textDocument/completion'] = function (params)
            local bufnr = vim.uri_to_bufnr(params.textDocument.uri)
            local line = vim.api.nvim_buf_get_lines(bufnr, 0, 1, false)[1] or ''
            -- 入力のたびに候補が変わる (引数の種類も変わる) ので毎回取り直させる
            return { isIncomplete = true, items = items_for(line:sub(1, params.position.character)) }
        end,
        ['completionItem/resolve'] = resolve,
        shutdown = function ()
            return vim.NIL
        end
    }
    return {
        request = function (method, params, callback, notify_reply_callback)
            request_id = request_id + 1
            local id = request_id
            vim.schedule(function ()
                local handler = handlers[method]
                if handler then
                    callback(nil, handler(params))
                else
                    callback({ code = -32601, message = 'method not found: ' .. method }, nil)
                end
                if notify_reply_callback then
                    notify_reply_callback(id)
                end
            end)
            return true, id
        end,
        notify = function (method)
            if method == 'exit' then
                closing = true
                dispatchers.on_exit(0, 15)
            end
            return true
        end,
        is_closing = function ()
            return closing
        end,
        terminate = function ()
            closing = true
        end
    }
end

function M.setup()
    vim.lsp.config(M.name, {
        cmd = server,
        filetypes = { 'vim' },
        -- laser の `:` 用 scratch バッファにだけ付ける
        root_dir = function (bufnr, on_dir)
            if vim.api.nvim_buf_get_name(bufnr):match '^untitled://laser%-cmdline/' then
                on_dir(vim.fn.stdpath 'state')
            end
        end
    })
    vim.lsp.enable(M.name)
end

return M
