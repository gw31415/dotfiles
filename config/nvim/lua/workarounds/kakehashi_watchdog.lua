-- kakehashi の要求詰まりを検知して kakehashi ごと再起動するウォッチドッグ。
--
-- WORKAROUND: kakehashi 1.0.0 の不具合 (https://github.com/atusy/kakehashi/issues/1179)
-- で、下流サーバ (rust-analyzer・emmylua_ls 等) が固まっても kakehashi の liveness
-- 監視が動かず、要求が返らないまま積み上がる (補完が出ない、rename が「Nothing to
-- rename」になる)。kakehashi には下流サーバ単体を再起動する手段が無いので、
-- Neovim 側で応答待ちが長すぎる要求を見つけたら `:lsp restart kakehashi` する。
-- 上流で直ったリリースが出たら、このファイルと呼び出し (tweaks.toml) を消す。

local M = {}

local NAME = 'kakehashi'

-- 応答待ちがこの秒数を超えたら詰まりとみなす。
-- 対話系 (補完・hover 等) は数秒で返るのが普通なので短め。
M.INTERACTIVE_TIMEOUT = 20
M.DEFAULT_TIMEOUT = 25
local INTERACTIVE = {
    ['textDocument/completion'] = true,
    ['completionItem/resolve'] = true,
    ['textDocument/hover'] = true,
    ['textDocument/signatureHelp'] = true,
    ['textDocument/documentHighlight'] = true,
    ['textDocument/definition'] = true,
    ['textDocument/references'] = true,
    ['textDocument/prepareRename'] = true,
    ['textDocument/rename'] = true
}
-- 正当に時間がかかりうるので監視しない。
local function ignored(method)
    return method:match '^workspace/' or method:match '^kakehashi/' or method == 'textDocument/formatting'
        or method == 'textDocument/rangeFormatting' or method == 'textDocument/rangesFormatting' or method == 'shutdown'
end

-- kakehashi はエディタの要求に 30 秒で null を返して打ち切ることがある
-- (下流は固まったまま)。所要時間がこの範囲の応答も詰まりとみなす。
M.KAKEHASHI_TIMEOUT = { 28, 32 }

-- 起動直後は下流の初期化 (cargo metadata 等) で正当に遅いので判定しない。
M.GRACE = 90

-- 再起動の連発防止: 前回から MIN_INTERVAL 秒は再起動しない。
-- WINDOW 秒以内に MAX_RESTARTS 回再起動したら、それ以降は通知だけにする。
M.MIN_INTERVAL = 120
M.WINDOW = 600
M.MAX_RESTARTS = 3
M.CHECK_INTERVAL_MS = 5000

---@type table<integer, table<integer, { t: number, ft: string }>> client_id -> request_id -> 開始時刻 (秒) と filetype
local started = {}
---@type table<integer, number> client_id -> 監視を始めてよい時刻
local grace_until = {}
---@type table<string, number> filetype -> 最後に要求が完了した時刻
local last_done = {}
local restarts = {} ---@type number[]
local gave_up = false
local timer ---@type uv.uv_timer_t?

local function now()
    return vim.uv.hrtime() / 1e9
end

local function notify(msg, level)
    vim.lsp.log.warn('[kakehashi_watchdog] ' .. msg)
    vim.schedule(function ()
        vim.notify(msg, level or vim.log.levels.WARN, { title = 'kakehashi' })
    end)
end

local function can_restart()
    local t = now()
    restarts = vim.tbl_filter(function (r) return t - r < M.WINDOW end, restarts)
    if #restarts >= M.MAX_RESTARTS then
        if not gave_up then
            gave_up = true
            notify(
                ('kakehashi が %d 分で %d 回詰まったので自動再起動を止めました。:lsp restart kakehashi で手動で戻してください')
                    :format(M.WINDOW / 60, M.MAX_RESTARTS), vim.log.levels.ERROR
            )
        end
        return false
    end
    return #restarts == 0 or t - restarts[#restarts] >= M.MIN_INTERVAL
end

local function restart(client, reason)
    if not can_restart() then return end
    restarts[#restarts + 1] = now()
    notify(('kakehashi を再起動します: %s'):format(reason))
    started[client.id] = nil
    vim.cmd.lsp { args = { 'restart', NAME } }
end

local function check()
    local t = now()
    for _, client in ipairs(vim.lsp.get_clients { name = NAME }) do
        local reqs = started[client.id]
        if reqs and not client:is_stopped() and t >= (grace_until[client.id] or 0) then
            for id, r in pairs(reqs) do
                local req = client.requests[id]
                if not req then
                    -- 応答済み (LspRequest が来ない経路で消えた分も掃除する)
                    reqs[id] = nil
                else
                    local limit = INTERACTIVE[req.method] and M.INTERACTIVE_TIMEOUT or M.DEFAULT_TIMEOUT
                    -- 重い要求が1件あるだけでなく、同じ filetype の要求がその後1件も
                    -- 完了していない (下流ごと止まっている) ときだけ詰まりとみなす。
                    if t - r.t > limit and (last_done[r.ft] or 0) < r.t then
                        restart(
                            client, ('%s (%s) が %d 秒応答しない'):format(req.method, r.ft, math.floor(t - r.t))
                        )
                        break
                    end
                end
            end
        end
    end
end

---@param opts? table 上の M.* の値を上書きする (確認用)
function M.setup(opts)
    for k, v in pairs(opts or {}) do
        M[k] = v
    end
    local group = vim.api.nvim_create_augroup('kakehashi_watchdog', {})
    vim.api.nvim_create_autocmd('LspRequest', {
        group = group,
        callback = function (args)
            local data = args.data
            local client = vim.lsp.get_client_by_id(data.client_id)
            if not client or client.name ~= NAME then return end
            local req = data.request
            local t = now()
            started[client.id] = started[client.id] or {}
            grace_until[client.id] = grace_until[client.id] or t + M.GRACE
            local reqs = started[client.id]
            if req.type == 'pending' then
                if not ignored(req.method) then
                    local ft = vim.api.nvim_buf_is_valid(req.bufnr) and vim.bo[req.bufnr].filetype or ''
                    reqs[data.request_id] = { t = t, ft = ft }
                end
            elseif req.type == 'complete' then
                local r = reqs[data.request_id]
                reqs[data.request_id] = nil
                if r then
                    last_done[r.ft] = t
                    local d = t - r.t
                    if d >= M.KAKEHASHI_TIMEOUT[1] and d <= M.KAKEHASHI_TIMEOUT[2] and t >= grace_until[client.id] then
                        vim.schedule(function ()
                            restart(
                                client,
                                ('%s (%s) が %d 秒で打ち切られた'):format(req.method, r.ft, math.floor(d))
                            )
                        end)
                    end
                end
            end
            -- 'cancel' は残す: 取り消し後も応答が来ないなら詰まっている。
        end
    })
    vim.api.nvim_create_autocmd('LspDetach', {
        group = group,
        callback = function (args)
            local client = vim.lsp.get_client_by_id(args.data.client_id)
            if client and client.name == NAME and client:is_stopped() then
                started[client.id] = nil
                grace_until[client.id] = nil
            end
        end
    })
    if not timer then
        timer = assert(vim.uv.new_timer())
        timer:start(M.CHECK_INTERVAL_MS, M.CHECK_INTERVAL_MS, vim.schedule_wrap(check))
    end
end

return M
