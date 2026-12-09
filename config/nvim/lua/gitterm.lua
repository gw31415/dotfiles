-- git を非対話で走らせ、出力を右上の浮動ウィンドウの term バッファに出す (:Git の中身)。
-- 終わったら、git がページャを使わず成功したときだけウィンドウを閉じる。引数は git にそのまま渡し、補完は git 付属の bash 補完を使う。
-- 既定の動きは opts で上書きできる (M.defaults < M.subcommands[サブコマンド] < run の opts)。
--
--   require 'gitterm'.run({ 'commit', '--amend' }, { editor = true })
--   require 'gitterm'.subcommands.push = { close = 'success' }
--   require 'gitterm'.create_command('Git')
local M = {}

-- 既定の動き。各項目は run の opts / M.subcommands[...] で上書きできる。
M.defaults = {
    -- 先頭に付けるコマンド。
    cmd = { 'git' },
    -- 作業ディレクトリ。nil なら今のバッファのファイルがある worktree の根 (無ければ :pwd)。
    cwd = nil,
    -- 足す環境変数。非対話にするため、エディタ・ページャ・パスワードの入力をさせない。
    -- GIT_PAGER は run が「ページャを呼んだら印を付けて cat する」スクリプトにする (close = 'pager')。
    env = {
        GIT_EDITOR = 'false',
        GIT_SEQUENCE_EDITOR = 'false',
        GIT_MERGE_AUTOEDIT = 'no',
        PAGER = 'cat',
        GIT_TERMINAL_PROMPT = '0',
    },
    -- git の pager.<サブコマンド> に足す設定 (-c pager.<k>=<v>)。既定でページャを使わないが、
    -- 読むための出力を出すコマンドをここで true にすると、close = 'pager' で閉じなくなる。
    pager = { status = true },
    -- true なら、git がエディタを開くときに今の Neovim で開く (M.editor)。
    -- 開いたバッファを保存して閉じると続き、保存せず閉じると git にエディタの失敗を返す。
    editor = false,
    -- エディタで開くときのウィンドウ (:{opener} {file})。
    editor_opener = 'botright split',
    -- 引数の先頭が % か # ならファイル名に展開する (:Git add % など)。
    expand = true,
    -- 終わったときに閉じるか: 'pager' (成功し、git がページャを使わなかったときだけ。log・diff・
    -- show・blame・branch の一覧など、読むための出力は git 自身がページャに流すので残る) /
    -- true (いつも) / false (q で閉じる) / 'success' (成功したときだけ) /
    -- function(code, ctx) -> boolean (ctx.paged はページャが使われたか)。
    close = 'pager',
    -- 閉じるまで待つミリ秒。
    linger = 0,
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
    -- git を走らせる前に呼ぶ function(args, opts) -> boolean。true を返すと git は走らせない
    -- (status を goda-filer の gitstatus: で開くなど、別のもので代わりに見せるとき)。args は展開後。
    handler = nil,
    -- 終わったときに呼ぶ function(code, ctx)。ctx = { args, buf, win, opts, code, paged }。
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

-- git を走らせる場所 (opts.cwd が無いとき): 今のバッファのファイルがある worktree の根 (無ければ :pwd)。
M.default_cwd = default_cwd

-- 右上に、今開いているものの下へ積む。
local function layout()
    local row = vim.o.showtabline == 2 and 1 or 0
    for _, f in ipairs(floats) do
        if vim.api.nvim_win_is_valid(f.win) then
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

-- git のページャ。印のファイル ($GITTERM_PAGED) を作り、出力はそのまま端末へ流す。
local pager_script = [=[#!/bin/sh
# lua/gitterm.lua が書き出す git のページャ。呼ばれた印を残して cat する。
[ -n "$GITTERM_PAGED" ] && : >"$GITTERM_PAGED"
exec cat
]=]

-- script を state の name に書き出し (中身が違うときだけ)、sh で走らせるコマンドを返す。
local function script_cmd(name, script)
    local path = vim.fs.joinpath(vim.fn.stdpath 'state', name)
    local f = io.open(path, 'r')
    local cur = f and f:read('*a')
    if f then f:close() end
    if cur ~= script then
        vim.fn.mkdir(vim.fs.dirname(path), 'p')
        vim.fn.writefile(vim.split(script, '\n', { plain = true }), path, 'b')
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
        -- 閉じても Neovim を終えない印 (init_lazy.lua の QuitPre が見る)。
        vim.b[buf].gitterm_editor = true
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
    -- 見せる名前 (タイトル・通知)。-c pager.* は省く。
    local shown = table.concat(vim.list_extend(vim.deepcopy(opts.cmd), args), ' ')
    if opts.handler and opts.handler(args, opts) then return end
    local cmd = vim.deepcopy(opts.cmd)
    for k, v in vim.spairs(opts.pager or {}) do
        vim.list_extend(cmd, { '-c', ('pager.%s=%s'):format(k, tostring(v)) })
    end
    vim.list_extend(cmd, args)
    local env = vim.deepcopy(opts.env or {})
    next_id = next_id + 1
    local id = next_id
    env.GITTERM_ID = tostring(id)
    local marker
    if env.GIT_PAGER == nil then
        marker = vim.fn.tempname()
        env.GITTERM_PAGED = marker
        env.GIT_PAGER = script_cmd('gitterm-pager.sh', pager_script)
    end
    if opts.editor then
        local ed = script_cmd('gitterm-editor.sh', editor_script)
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
        title = w.title or (' ' .. shown .. ' '):sub(1, width),
        title_pos = w.title_pos or 'left',
        focusable = true,
    })
    local win = vim.api.nvim_open_win(buf, opts.enter, config)
    table.insert(floats, { win = win })
    layout()

    local ctx = { args = args, buf = buf, win = win, opts = opts }
    local job
    vim.api.nvim_win_call(win, function()
        job = vim.fn.jobstart(cmd, {
            term = true,
            cwd = cwd,
            env = env,
            on_exit = function(_, code)
                runs[id] = nil
                ctx.code = code
                ctx.paged = marker ~= nil and vim.uv.fs_stat(marker) ~= nil
                if marker then os.remove(marker) end
                vim.schedule(function()
                    if code ~= 0 and opts.notify_on_error then
                        vim.notify(('%s (exit %d)\n%s'):format(shown, code, tail(buf, 10)), vim.log.levels.ERROR)
                    end
                    if opts.on_exit then opts.on_exit(code, ctx) end
                    local c = opts.close
                    local should = c == true
                        or (c == 'success' and code == 0)
                        or (c == 'pager' and code == 0 and not ctx.paged)
                        or (type(c) == 'function' and c(code, ctx))
                    if should then
                        vim.defer_fn(function() close(win) end, opts.linger or 0)
                    end
                end)
            end,
        })
    end)
    if job <= 0 then
        close(win)
        vim.notify('gitterm: ' .. shown .. ' を起動できません', vim.log.levels.ERROR)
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

-- 残っている窓をすべて閉じる。
function M.close_all()
    for _, f in ipairs(vim.deepcopy(floats)) do close(f.win) end
end

-- いちばん新しい窓に入る (スクロールして読む・q で閉じる)。無ければ false。
function M.focus()
    for i = #floats, 1, -1 do
        if vim.api.nvim_win_is_valid(floats[i].win) then
            vim.api.nvim_set_current_win(floats[i].win)
            return true
        end
    end
    return false
end

-- git 付属の bash 補完 (git-completion.bash) の場所。nil なら M.complete が初回に探す。
M.bash_completion = nil

local function find_bash_completion()
    local cands = {}
    local git = vim.fn.exepath('git')
    if git ~= '' then
        -- 走らせる git と同じ版の補完を優先する (Homebrew の Cellar や Nix のストアの中)。
        local prefix = vim.fs.dirname(vim.fs.dirname(vim.uv.fs_realpath(git) or git))
        vim.list_extend(cands, {
            prefix .. '/etc/bash_completion.d/git-completion.bash',
            prefix .. '/share/bash-completion/completions/git',
            prefix .. '/share/git-core/contrib/completion/git-completion.bash',
            prefix .. '/share/git-core/git-completion.bash',
        })
    end
    vim.list_extend(cands, {
        '/opt/homebrew/etc/bash_completion.d/git-completion.bash',
        '/usr/local/etc/bash_completion.d/git-completion.bash',
        '/usr/share/bash-completion/completions/git',
        '/Library/Developer/CommandLineTools/usr/share/git-core/git-completion.bash',
    })
    for _, f in ipairs(cands) do
        if vim.uv.fs_stat(f) then return f end
    end
end

-- $1 の git-completion.bash を読み、$2 (git から始まるコマンドライン) の補完候補を 1 行ずつ出す。
local bash_script = [=[
source "$1" 2>/dev/null || exit 1
files=
# git の補完はパスを出すときに compopt -o filenames を呼ぶ。ディレクトリに / を付けるために覚えておく。
# (呼び出し元が IFS を改行にしているので "$*" ではなく 1 つずつ見る)
compopt() { local a; for a; do [ "$a" = filenames ] && files=1; done; return 0; }
COMP_LINE=$2
COMP_POINT=${#COMP_LINE}
read -ra COMP_WORDS <<<"$COMP_LINE"
case $COMP_LINE in '' | *[[:space:]]) COMP_WORDS+=('') ;; esac
COMP_CWORD=$((${#COMP_WORDS[@]} - 1))
cur=${COMP_WORDS[COMP_CWORD]}
COMPREPLY=()
__git_wrap__git_main 2>/dev/null
if [ ${#COMPREPLY[@]} -eq 0 ]; then
    # git の補完は -o bashdefault -o default 付きで登録されるので、候補が無ければファイル名を出す。
    files=1
    mapfile -t COMPREPLY < <(compgen -f -- "$cur")
fi
for w in "${COMPREPLY[@]}"; do
    w=${w% }
    [ -n "$files" ] && [ -d "$w" ] && w=$w/
    printf '%s\n' "$w"
done
]=]

-- git 付属の bash 補完で git の引数を補う。cmdline は :Git から始まる今のコマンドライン。
function M.complete(name, cmdline, pos)
    local line = cmdline:sub(1, pos)
    local _, e = line:find('%f[%w]' .. name .. '!?%s')
    if not e then return {} end
    M.bash_completion = M.bash_completion or find_bash_completion()
    if not M.bash_completion then return {} end
    local query = 'git ' .. line:sub(e + 1)
    local ok, res = pcall(function()
        return vim.system(
            { 'bash', '--norc', '--noprofile', '-c', bash_script, 'gitterm', M.bash_completion, query },
            { text = true, cwd = M.defaults.cwd or default_cwd() }
        ):wait(3000)
    end)
    if not ok or res.code ~= 0 or not res.stdout then return {} end
    -- bash は = と : で語を区切るので、--strategy=re や HEAD:pa の候補は区切りより後ろだけになる。
    -- :Git の補完は空白で区切った語ごと置き換えるので、前を付け直す。
    local word = query:match('%S*$')
    local head = word:match('^(.*[=:])') or ''
    local items, seen = {}, {}
    for w in vim.gsplit(res.stdout, '\n', { plain = true, trimempty = true }) do
        if head ~= '' and not vim.startswith(w, head) then w = head .. w end
        if not seen[w] then
            seen[w] = true
            -- :Git は <f-args> と同じく空白で分けるので、空白と \ を逃がす。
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
