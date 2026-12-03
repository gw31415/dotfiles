-- 終了時に、各ウィンドウの表示範囲の semantic tokens (kakehashi が付ける色) を保存し、
-- 次の起動でそのファイルを読んだときに仮の色として貼る。LSP のトークンが届いたら外す。
--
-- なぜ要るか:
--   色は kakehashi の semantic tokens が付けるが、届くのは起動から 1 秒ほど後。
--   それまでは syntax (TOML 内の Lua は文字列 1 色) → 組み込み treesitter (細部が違う色)
--   と切り替わって見えるので、:restart のたびに画面がちらつく。
--
-- 保存した範囲の行の内容が変わっていたら貼らない。貼った色はトークン受信・編集・
-- 一定時間のどれかで消す。貼っている間は組み込み treesitter のハイライトを起動せず
-- (vim.b.semantic_tokens_snapshot で知らせる)、トークンが来ないまま消したときに起動する。
-- 前回の記録が無いファイルは、これまでどおり treesitter → トークンの順になる。
local M = {}

local cache_path = vim.fs.joinpath(vim.fn.stdpath 'cache', 'semantic_tokens_snapshot.mpack')
local ns = vim.api.nvim_create_namespace 'semantic_tokens_snapshot'
-- 組み込みの treesitter ハイライタ (100) より上、semantic tokens (125〜) より下。
-- トークンの無い所は最終的に Normal になるので、syntax・treesitter の色をこれで隠す
local NORMAL_PRIORITY = 101
local TIMEOUT_MS = 5000

---@return integer[]
local function token_namespaces()
    -- トークンが届く前に終了したときは、貼っている色をそのまま保存し直す
    local ids = { ns }
    for name, id in pairs(vim.api.nvim_get_namespaces()) do
        if name:find('^nvim%.lsp%.semantic_tokens') then ids[#ids + 1] = id end
    end
    return ids
end

---@param buf integer
---@param top integer 0-based
---@param bot integer 0-based, exclusive
local function lines_hash(buf, top, bot)
    return vim.fn.sha256(table.concat(vim.api.nvim_buf_get_lines(buf, top, bot, false), '\n'))
end

function M.save()
    local namespaces = token_namespaces()
    local entries = {}
    for _, win in ipairs(vim.api.nvim_list_wins()) do
        local buf = vim.api.nvim_win_get_buf(win)
        local name = vim.api.nvim_buf_get_name(buf)
        if name ~= '' and vim.bo[buf].buftype == '' and vim.api.nvim_win_get_config(win).relative == '' then
            local top = vim.fn.line('w0', win) - 1
            local bot = vim.fn.line('w$', win)
            local marks = {}
            for _, id in ipairs(namespaces) do
                local found = vim.api.nvim_buf_get_extmarks(buf, id, { top, 0 }, { bot - 1, -1 }, { details = true })
                for _, m in ipairs(found) do
                    local d = m[4]
                    if d.hl_group and d.end_row then
                        marks[#marks + 1] = { m[2], m[3], d.end_row, d.end_col, d.hl_group, d.priority }
                    end
                end
            end
            if #marks > 0 then
                entries[#entries + 1] = {
                    path = name,
                    top = top,
                    bot = bot,
                    hash = lines_hash(buf, top, bot),
                    marks = marks
                }
            end
        end
    end
    -- トークンが付く前に終了したときなど。前回の記録は内容を照合してから使うので残しておく
    if #entries == 0 then return end
    vim.fn.mkdir(vim.fs.dirname(cache_path), 'p')
    local f = io.open(cache_path, 'wb')
    if not f then return end
    f:write(vim.mpack.encode(entries))
    f:close()
end

---@type table[]?
local snapshot

local function load()
    if snapshot then return snapshot end
    snapshot = {}
    local f = io.open(cache_path, 'rb')
    if not f then return snapshot end
    local ok, data = pcall(vim.mpack.decode, f:read '*a')
    f:close()
    if ok and type(data) == 'table' then snapshot = data end
    return snapshot
end

---@param buf integer
local function clear(buf)
    if vim.api.nvim_buf_is_valid(buf) then
        vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
    end
end

---@param buf integer
function M.apply(buf)
    local name = vim.api.nvim_buf_get_name(buf)
    if name == '' then return end
    local applied = false
    clear(buf)
    for _, e in ipairs(load()) do
        if e.path == name and not e.done
            and vim.api.nvim_buf_line_count(buf) >= e.bot and lines_hash(buf, e.top, e.bot) == e.hash then
            pcall(vim.api.nvim_buf_set_extmark, buf, ns, e.top, 0, {
                end_row = e.bot,
                end_col = 0,
                hl_group = 'Normal',
                priority = NORMAL_PRIORITY
            })
            for _, m in ipairs(e.marks) do
                pcall(vim.api.nvim_buf_set_extmark, buf, ns, m[1], m[2], {
                    end_row = m[3],
                    end_col = m[4],
                    hl_group = m[5],
                    priority = m[6]
                })
            end
            applied = true
        end
    end
    if not applied or vim.b[buf].semantic_tokens_snapshot then return end
    vim.b[buf].semantic_tokens_snapshot = true

    -- :restart のセッション復元はバッファを読み直す (BufUnload → BufReadPost) ので、
    -- BufUnload では終わらせない。読み直した後の BufReadPost でもう一度貼る
    local group = vim.api.nvim_create_augroup('semantic_tokens_snapshot_' .. buf, {})
    local function done(event)
        if not vim.b[buf].semantic_tokens_snapshot then return end
        vim.b[buf].semantic_tokens_snapshot = nil
        for _, e in ipairs(snapshot) do
            if e.path == name then e.done = true end
        end
        pcall(vim.api.nvim_del_augroup_by_id, group)
        vim.schedule(function ()
            -- トークンを描いた後に消す
            clear(buf)
            -- トークンが来ないまま消したときは、記録の代わりに treesitter で色を付ける
            if event ~= 'LspTokenUpdate' and vim.api.nvim_buf_is_valid(buf) and vim.bo[buf].filetype ~= '' then
                pcall(vim.treesitter.start, buf)
            end
        end)
    end
    vim.api.nvim_create_autocmd({ 'LspTokenUpdate', 'TextChanged', 'TextChangedI' }, {
        group = group,
        buffer = buf,
        callback = function (args) done(args.event) end
    })
    vim.api.nvim_create_autocmd('BufWipeout', {
        group = group,
        buffer = buf,
        callback = function () done('BufWipeout') end
    })
    vim.defer_fn(function () done('timeout') end, TIMEOUT_MS)
end

function M.setup()
    local group = vim.api.nvim_create_augroup('semantic_tokens_snapshot', {})
    vim.api.nvim_create_autocmd('BufReadPost', {
        group = group,
        callback = function (args) M.apply(args.buf) end
    })
    vim.api.nvim_create_autocmd('VimLeavePre', {
        group = group,
        callback = function () pcall(M.save) end
    })
end

return M
