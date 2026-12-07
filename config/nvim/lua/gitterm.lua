-- git を非対話で走らせ、出力を右上の浮動ウィンドウの term バッファに出す (:Gin の中身)。
-- 終わったらウィンドウを閉じる。引数は git にそのまま渡し、補完は fish の git 補完を使う。
-- 既定の動きは opts で上書きできる (M.defaults < M.subcommands[サブコマンド] < run の opts)。
--
--   require 'gitterm'.run({ 'commit', '--amend' }, { editor = true })
--   require 'gitterm'.subcommands.push = { close = 'success' }
--   require 'gitterm'.create_command('Gin')
local M = {}

-- 既定の動き。各項目は run の opts / M.subcommands[...] で上書きできる。
M.defaults = {
    -- 先頭に付けるコマンド。
    cmd = { 'git' },
    -- 作業ディレクトリ。nil なら今のバッファのファイルがある worktree の根 (無ければ :pwd)。
    cwd = nil,
    -- 足す環境変数。非対話にするため、エディタ・ページャ・パスワードの入力をさせない。
    env = {
        GIT_EDITOR = 'false',
        GIT_SEQUENCE_EDITOR = 'false',
        GIT_MERGE_AUTOEDIT = 'no',
        GIT_PAGER = 'cat',
        PAGER = 'cat',
        GIT_TERMINAL_PROMPT = '0',
    },
    -- true なら、git がエディタを開くときに今の Neovim で開く (M.editor)。
    -- 開いたバッファを保存して閉じると続き、保存せず閉じると git にエディタの失敗を返す。
    editor = false,
    -- エディタで開くときのウィンドウ (:{opener} {file})。
    editor_opener = 'botright split',
    -- 引数の先頭が % か # ならファイル名に展開する (:Gin add % など)。
    expand = true,
    -- 終わったときに閉じるか: true (いつも) / false (q で閉じる) / 'success' (成功したときだけ) /
    -- function(code) -> boolean。
    close = true,
    -- 閉じるまで待つミリ秒。
    linger = 0,
    -- 浮動ウィンドウはこのミリ秒だけ隠して走らせ、まだ終わっていなければ出す。
    -- 先に終わって成功し、何も出力しなかったときは一度も出さない (一瞬出て消えるのを防ぐ)。
    delay = 200,
    -- 一度出したら、少なくともこのミリ秒は出しておく (速く終わったときに一瞬で消えないように)。
    min_visible = 1000,
    -- 失敗したら出力の末尾を vim.notify で残す (閉じても読めるように)。
    notify_on_error = true,
    -- 浮動ウィンドウに入るか。
    enter = false,
    -- 浮動ウィンドウの設定 (nvim_open_win)。width / height は関数でもよい。row / col は右上に積むので自動。
    win = {
        width = function() return math.max(40, math.min(100, math.floor(vim.o.columns * 0.45))) end,
        height = 12,
        border = 'rounded',
        style = 'minimal',
        zindex = 60,
    },
    -- 終わったときに呼ぶ function(code, ctx)。ctx = { args, buf, win, opts }。
    on_exit = nil,
}

-- サブコマンドごとの上書き (git の最初のサブコマンド名で引く)。
M.subcommands = {}

-- 今開いている浮動ウィンドウ (右上から積む順)。
local floats = {}

local function resolve(v, ...)
    if type(v) == 'function' then return v(...) end
    return v
end

-- git の大域オプションを飛ばした最初の引数 (サブコマンド)。
local function subcommand(args)
    local takes_value = { ['-C'] = true, ['-c'] = true, ['--git-dir'] = true, ['--work-tree'] = true, ['--namespace'] = true }
    local i = 1
    while i <= #args do
        local a = args[i]
        if takes_value[a] then
            i = i + 2
        elseif a:sub(1, 1) == '-' then
            i = i + 1
        else
            return a
        end
    end
end

-- opts を M.defaults < M.subcommands[sub] < opts の順に重ねる。
function M.resolve_opts(args, opts)
    local sub = subcommand(args)
    return vim.tbl_deep_extend('force', {}, M.defaults, sub and M.subcommands[sub] or {}, opts or {})
end

local function default_cwd()
    local name = vim.api.nvim_buf_get_name(0)
    local dir = (vim.bo.buftype == '' and name ~= '') and vim.fs.dirname(name) or vim.fn.getcwd()
    if vim.fn.isdirectory(dir) == 0 then dir = vim.fn.getcwd() end
    return vim.fs.root(dir, '.git') or dir
end

-- 右上に、今開いているものの下へ積む。
local function layout()
    local row = vim.o.showtabline == 2 and 1 or 0
    for _, f in ipairs(floats) do
        if vim.api.nvim_win_is_valid(f.win) and not vim.api.nvim_win_get_config(f.win).hide then
            local c = vim.api.nvim_win_get_config(f.win)
            vim.api.nvim_win_set_config(f.win, { relative = 'editor', row = row, col = vim.o.columns - c.width - 2 })
            row = row + c.height + 2
        end
    end
end

local function forget(win)
    for i, f in ipairs(floats) do
        if f.win == win then table.remove(floats, i) break end
    end
    layout()
end

local function close(win)
    if vim.api.nvim_win_is_valid(win) then vim.api.nvim_win_close(win, true) end
    forget(win)
end

local function tail(buf, n)
    if not vim.api.nvim_buf_is_valid(buf) then return '' end
    local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
    while #lines > 0 and lines[#lines]:match('^%s*$') do table.remove(lines) end
    return table.concat(lines, '\n', math.max(1, #lines - n + 1))
end

-- git が開くエディタ。Neovim の term ジョブには $NVIM が入るので、そこへ開くよう頼み、
-- 端末 (pty) から 1 行読むまで待つ。結果 (ok / abort) は M.editor が端末へ書く。
-- nvim のクライアントに端末の入力を食われないよう、その stdin は外す。
local editor_script = [=[#!/bin/sh
# lua/gitterm.lua が書き出す git のエディタ。$NVIM の Neovim で開き、端末から ok が来るまで待つ。
stty -echo 2>/dev/null
nvim --server "$NVIM" --remote-expr "luaeval('require\"gitterm\".editor(_A[1], _A[2])', [\"$1\", $GITTERM_ID])" </dev/null >/dev/null 2>&1 || { stty echo 2>/dev/null; exit 1; }
IFS= read -r r
stty echo 2>/dev/null
[ "$r" = ok ]
]=]

-- エディタのスクリプトを state に書き出し、GIT_EDITOR に入れるコマンドを返す。
local function editor_cmd()
    local path = vim.fs.joinpath(vim.fn.stdpath 'state', 'gitterm-editor.sh')
    local f = io.open(path, 'r')
    local cur = f and f:read('*a')
    if f then f:close() end
    if cur ~= editor_script then
        vim.fn.writefile(vim.split(editor_script, '\n', { plain = true }), path, 'b')
    end
    return 'sh ' .. vim.fn.shellescape(path)
end

-- run ごとの番号 → { job, opener }。エディタのスクリプトは $GITTERM_ID でこれを引く
-- (ジョブ番号は jobstart の後でしか分からず、環境変数に入れられないため)。
local runs = {}
local next_id = 0

-- git のエディタとして file を開く。保存して閉じたら ok、保存せず閉じたら失敗を返す。
function M.editor(file, id)
    local r = runs[id]
    if not r then return 1 end
    local job, opener = r.job, r.opener
    vim.schedule(function()
        local ok, err = pcall(vim.cmd, opener .. ' ' .. vim.fn.fnameescape(file))
        if not ok then
            pcall(vim.fn.chansend, job, 'abort\n')
            vim.notify('gitterm: ' .. tostring(err), vim.log.levels.ERROR)
            return
        end
        local buf = vim.api.nvim_get_current_buf()
        vim.bo[buf].bufhidden = 'wipe'
        local written = false
        local group = vim.api.nvim_create_augroup('gitterm.editor.' .. buf, {})
        vim.api.nvim_create_autocmd('BufWritePost', {
            group = group, buffer = buf, callback = function() written = true end,
        })
        vim.api.nvim_create_autocmd({ 'BufUnload', 'BufHidden' }, {
            group = group, buffer = buf, once = true,
            callback = function()
                vim.api.nvim_del_augroup_by_id(group)
                pcall(vim.fn.chansend, job, written and 'ok\n' or 'abort\n')
            end,
        })
    end)
    return 0
end

-- git (opts.cmd) を args で走らせる。{ args, buf, win, job, opts } を返す (終わると code も入る)。
function M.run(args, opts)
    args = vim.deepcopy(args or {})
    opts = M.resolve_opts(args, opts)
    if opts.expand then
        for i, a in ipairs(args) do
            if a:match('^[%%#]') then args[i] = vim.fn.expand(a) end
        end
    end
    local cmd = vim.list_extend(vim.deepcopy(opts.cmd), args)
    local env = vim.deepcopy(opts.env or {})
    next_id = next_id + 1
    local id = next_id
    env.GITTERM_ID = tostring(id)
    if opts.editor then
        local ed = editor_cmd()
        env.GIT_EDITOR = ed
        env.GIT_SEQUENCE_EDITOR = ed
        env.GIT_MERGE_AUTOEDIT = nil
    end

    local cwd = opts.cwd or default_cwd()

    local buf = vim.api.nvim_create_buf(false, true)
    local w = opts.win or {}
    local width = resolve(w.width)
    local height = resolve(w.height)
    local config = vim.tbl_extend('force', w, {
        relative = 'editor',
        width = width,
        height = height,
        row = 0,
        col = vim.o.columns - width - 2,
        title = w.title or (' ' .. table.concat(cmd, ' ') .. ' '):sub(1, width),
        title_pos = w.title_pos or 'left',
        focusable = true,
        hide = (opts.delay or 0) > 0,
    })
    local win = vim.api.nvim_open_win(buf, opts.enter, config)
    table.insert(floats, { win = win })
    layout()

    local ctx = { args = args, buf = buf, win = win, opts = opts }
    local shown_at
    local function show()
        if shown_at or not vim.api.nvim_win_is_valid(win) then return end
        shown_at = vim.uv.now()
        vim.api.nvim_win_set_config(win, { hide = false })
        layout()
    end
    if config.hide then
        vim.defer_fn(function() if ctx.code == nil then show() end end, opts.delay)
    else
        show()
    end
    local job
    vim.api.nvim_win_call(win, function()
        job = vim.fn.jobstart(cmd, {
            term = true,
            cwd = cwd,
            env = env,
            on_exit = function(_, code)
                runs[id] = nil
                ctx.code = code
                vim.schedule(function()
                    if code ~= 0 and opts.notify_on_error then
                        vim.notify(('%s (exit %d)\n%s'):format(table.concat(cmd, ' '), code, tail(buf, 10)), vim.log.levels.ERROR)
                    end
                    if opts.on_exit then opts.on_exit(code, ctx) end
                    local c = opts.close
                    local should = c == true or (c == 'success' and code == 0) or (type(c) == 'function' and c(code))
                    if not shown_at then
                        if should and code == 0 and tail(buf, 1) == '' then return close(win) end
                        show()
                    end
                    if should then
                        local left = (opts.min_visible or 0) - (vim.uv.now() - shown_at)
                        vim.defer_fn(function() close(win) end, math.max(opts.linger or 0, left))
                    end
                end)
            end,
        })
    end)
    if job <= 0 then
        close(win)
        vim.notify('gitterm: ' .. table.concat(cmd, ' ') .. ' を起動できません', vim.log.levels.ERROR)
        return
    end
    -- jobstart の後に置く (term バッファになってから)。
    vim.bo[buf].bufhidden = 'wipe'
    vim.keymap.set('n', 'q', function() close(win) end, { buffer = buf, nowait = true })
    vim.api.nvim_create_autocmd('WinClosed', {
        pattern = tostring(win), once = true, callback = function() forget(win) end,
    })
    runs[id] = { job = job, opener = opts.editor_opener }
    ctx.job = job
    return ctx
end

-- fish に尋ねた結果。同じ文脈 (今の語より前と、語のディレクトリ部分、- で始まるか) では
-- 尋ね直さず、ここから今の語で絞る。キーを打つたびに fish を起こさないため。
local cache = { key = nil, words = {} }
-- 次にコマンドラインを開いたときは尋ね直す (ブランチやファイルが変わっている)。
vim.api.nvim_create_autocmd('CmdlineLeave', {
    group = vim.api.nvim_create_augroup('gitterm.complete', {}),
    callback = function() cache = { key = nil, words = {} } end,
})

-- コマンドラインの末尾の語 (\ で逃がした空白は語の内側) と、その前。
local function split_last(s)
    local i = #s
    while i > 0 do
        local c = s:sub(i, i)
        if c:match('%s') and s:sub(i - 1, i - 1) ~= '\\' then break end
        i = i - 1
    end
    return s:sub(1, i), s:sub(i + 1)
end

local function unescape(s) return (s:gsub('\\(.)', '%1')) end

-- fish の補完 (complete -C) で git の引数を補う。cmdline は :Gin から始まる今のコマンドライン。
function M.complete(name, cmdline, pos)
    local line = cmdline:sub(1, pos)
    local _, e = line:find('%f[%w]' .. name .. '!?%s')
    if not e then return {} end
    local head, word = split_last(line:sub(e + 1))
    local key = head .. (word:match('^(.*/)') or '') .. (word:sub(1, 1) == '-' and '-' or '')
    if cache.key ~= key then
        local out = vim.fn.systemlist({ 'fish', '-c', 'complete --do-complete=$argv[1]', 'git ' .. key })
        local words, seen = {}, {}
        if vim.v.shell_error == 0 then
            for _, l in ipairs(out) do
                local w = l:match('^[^\t]*')
                if w ~= '' and not seen[w] then
                    seen[w] = true
                    table.insert(words, w)
                end
            end
        end
        cache = { key = key, words = words }
    end
    local prefix = unescape(word)
    local items = {}
    for _, w in ipairs(cache.words) do
        if vim.startswith(w, prefix) then
            -- :Gin は <f-args> と同じく空白で分けるので、空白と \ を逃がす。
            table.insert(items, (w:gsub('[\\ ]', '\\%0')))
        end
    end
    return items
end

-- 引数を git に渡すユーザーコマンド name を作る。defaults は run に渡す opts。
function M.create_command(name, defaults)
    vim.api.nvim_create_user_command(name, function(c)
        M.run(c.fargs, defaults)
    end, {
        nargs = '*',
        desc = 'git を浮動ウィンドウの端末で走らせる',
        complete = function(_, cmdline, pos) return M.complete(name, cmdline, pos) end,
    })
end

return M
