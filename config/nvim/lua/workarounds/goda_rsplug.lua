-- rsplug で入れた goda.vim 系プラグインのバイナリを、プラグイン更新後に作り直す。
--
-- なぜ要るか:
--   goda.vim は「ソースが新しければバイナリを作り直す」判定 (goda#outdated()) を、
--   ビルド時に記録した stamp のディレクトリの .git/HEAD やファイルの時刻で行う。
--   これは vim-plug のように同じ場所で git pull する前提の仕組み。
--   rsplug は更新のたびに新しい pack/_gen/opt/<hash> を作り、古いディレクトリは
--   前の世代 (最大64) のために残すので、stamp が指す古いディレクトリは何も変わらない。
--   そのため版番号 (goda のプロトコル版・プラグインの s:version) が変わらない更新では、
--   古いソースから作ったバイナリが使われ続ける。
--
-- 何をするか:
--   バイナリの隣の go.work (goda#build() が書く) に並んだモジュールのディレクトリと、
--   今の 'runtimepath' にある同じモジュールのディレクトリを比べる。場所が違っても、
--   Go のソース (.go・go.mod・go.sum) の内容のハッシュが同じなら何もしない (設定の変更で
--   rsplug の世代が変わっただけ)。違うときだけ作り直す。ハッシュと場所はバイナリの隣の
--   {bin}.srcstate に残し、場所が同じなら次からは比べない。
--   go.work に無いモジュール (設定モジュールなど rtp に無いもの) は見ない。
--   go:embed のファイルは見ない (goda.vim 系は使っていない)。
--   場所だけ変わったときは goda.vim の stamp ({bin}.stamp) のパスも新しい場所に直す。
--   goda.vim はモジュールの場所 (go.work の use) が違うだけでも作り直し、古い世代の
--   ディレクトリが消えてもソースが消えたとして作り直すため。
--   goda.vim 本体がこの判定を持ったら、このモジュールごと消してよい。
--
-- build_stale() は、ここまでの判定と goda.vim 自身の判定 (goda#outdated()) を、
-- Neovim を使っている最中ではなく裏で済ませる。呼ぶのは watch_rebuild() が立てる
-- 裏の headless Neovim で、設定モジュール (config/goda-*) の変更と rsplug の新しい世代を
-- 開いている Neovim が拾い、起動したときにも前の作り直しから変わっていれば流す。
-- 常駐や mise のタスク、コマンドは置かない (2026-12-07 Ama)。
-- 使うときの作り直し (rebuild_if_moved と goda.vim の自動ビルド) は安全網として残す。
local M = {}

--- ディレクトリの go.mod のモジュール名。無ければ nil。
---@param dir string
---@return string?
local function module_of(dir)
    local ok, lines = pcall(vim.fn.readfile, dir .. '/go.mod', '', 20)
    if not ok then return nil end
    for _, line in ipairs(lines) do
        local m = line:match '^module%s+"?([^"%s]+)'
        if m then return m end
    end
end

---@param path string
---@return string
local function real(path)
    return vim.uv.fs_realpath(path) or vim.fs.normalize(path)
end

--- go.work の use に並んだディレクトリ (絶対パス、実体)。
---@param work string go.work のパス
---@return string[]
local function used_dirs(work)
    local ok, lines = pcall(vim.fn.readfile, work)
    if not ok then return {} end
    local base = vim.fs.dirname(work)
    local dirs = {}
    local in_use = false
    for _, line in ipairs(lines) do
        local single = line:match '^use%s+(.+)$'
        if line:match '^use%s*%($' then
            in_use = true
        elseif in_use and line:match '^%s*%)' then
            in_use = false
        elseif in_use or (single and single ~= '(') then
            local p = vim.trim(single or line):gsub('^"(.*)"$', '%1')
            if p ~= '' then
                if not vim.startswith(p, '/') then p = base .. '/' .. p end
                dirs[#dirs + 1] = real(p)
            end
        end
    end
    return dirs
end

--- 'runtimepath' で go.mod を持つディレクトリを、モジュール名 → 実体パスで (最初のものを)。
---@return table<string, string>
local function rtp_modules()
    local mods = {}
    for _, dir in ipairs(vim.opt.runtimepath:get()) do
        local m = module_of(dir)
        if m and not mods[m] then mods[m] = real(dir) end
    end
    return mods
end

--- dir 以下の Go のソース (.go・go.mod・go.sum、.git は除く) の内容のハッシュ。
--- パスや時刻には依らない。
---@param dir string
---@return string
local function source_hash(dir)
    local files = {}
    for path, t in vim.fs.dir(dir, { depth = math.huge, skip = function (d) return d ~= '.git' end }) do
        if t == 'file' and (path:match '%.go$' or path:match '[^/]*$' == 'go.mod' or path:match '[^/]*$' == 'go.sum') then
            files[#files + 1] = path
        end
    end
    table.sort(files)
    local parts = {}
    for _, f in ipairs(files) do
        local ok, body = pcall(vim.fn.readblob, dir .. '/' .. f)
        parts[#parts + 1] = f .. '\0' .. (ok and vim.fn.sha256(body) or '')
    end
    return vim.fn.sha256(table.concat(parts, '\n'))
end

--- バイナリを作ったときのソースの記録 ({bin}.srcstate): モジュール名 → { dir, hash }。
---@param bin string
---@return table<string, { dir: string, hash: string }>
local function read_state(bin)
    local ok, lines = pcall(vim.fn.readfile, bin .. '.srcstate')
    if not ok then return {} end
    local ok2, state = pcall(vim.json.decode, table.concat(lines, ''))
    return ok2 and type(state) == 'table' and state or {}
end

---@param bin   string
---@param state table
local function write_state(bin, state)
    pcall(vim.fn.writefile, { vim.json.encode(state) }, bin .. '.srcstate')
end

--- 今の rtp のモジュールの dir と内容のハッシュを記録する。
---@param bin  string
---@param work string
local function record(bin, work)
    local mods = rtp_modules()
    local state = {}
    for _, dir in ipairs(used_dirs(work)) do
        local m = module_of(dir)
        local now = m and mods[m]
        if now then
            state[m] = { dir = now, hash = source_hash(now) }
        end
    end
    write_state(bin, state)
end

--- goda.vim の stamp ({bin}.stamp) にあるパスのうち、old の下にあるものを new の下に直す。
--- 中身が同じまま rsplug の世代だけが変わったときに使う。
---@param bin string
---@param old string
---@param new string
local function move_stamp(bin, old, new)
    local stamp = bin .. '.stamp'
    local ok, lines = pcall(vim.fn.readfile, stamp)
    if not ok then return end
    local ok2, deps = pcall(vim.json.decode, table.concat(lines, ''))
    if not ok2 or type(deps) ~= 'table' then return end
    local function fix(p)
        if type(p) ~= 'string' then return p end
        if p == old then return new end
        if vim.startswith(p, old .. '/') then return new .. p:sub(#old + 1) end
        return p
    end
    for _, key in ipairs { 'files', 'git' } do
        for i, p in ipairs(deps[key] or {}) do deps[key][i] = fix(p) end
    end
    for _, use in ipairs(deps.uses or {}) do
        if type(use) == 'table' then use[2] = fix(use[2]) end
    end
    pcall(vim.fn.writefile, { vim.json.encode(deps) }, stamp)
end

--- goda.vim の設定型プラグイン {name} (autoload goda_{name}.vim) のバイナリが、
--- 今ロードしているプラグインとは別のディレクトリから作られていて、かつソースの内容も
--- 違えば作り直す。場所だけ変わって中身が同じ (設定の変更で世代が変わっただけ) なら、
--- 記録を新しい場所に直すだけで作り直さない。
--- プラグインの lua_after から呼ぶ (依存の goda.vim も rtp にある時点)。
---@param name string goda#configured#new() の名前 ('anymotion' など)
function M.rebuild_if_moved(name)
    local user_bin = vim.g['goda_' .. name .. '#binary']
    local bin = user_bin and vim.fn.expand(user_bin)
        or vim.fs.joinpath(vim.fn.stdpath 'cache', 'goda-' .. name, 'goda-' .. name)
    if vim.fn.executable(bin) ~= 1 then return end -- 無ければ goda.vim が作る
    local work = vim.fs.joinpath(vim.fs.dirname(bin), 'go.work')
    local mods = rtp_modules()
    local state = read_state(bin)
    local changed = false -- 記録の dir を直したか
    for _, dir in ipairs(used_dirs(work)) do
        local m = module_of(dir)
        local now = m and mods[m]
        if now then
            -- 記録があればその場所、無ければ go.work の場所が、バイナリを作ったソース。
            local built = state[m] and state[m].dir or dir
            if now ~= built then
                -- 場所が変わった: 中身を比べる (古い場所が消えていれば比べられないので作り直す)。
                local old_hash = state[m] and state[m].hash or (vim.uv.fs_stat(built) and source_hash(built))
                if old_hash and old_hash == source_hash(now) then
                    state[m] = { dir = now, hash = old_hash }
                    move_stamp(bin, built, now)
                    changed = true
                else
                    vim.notify(
                        ('goda-%s: %s のソースが変わったので作り直します'):format(name, m),
                        vim.log.levels.INFO
                    )
                    local ok, err = pcall(vim.fn['goda_' .. name .. '#build'])
                    if ok then
                        record(bin, work)
                    else
                        vim.notify(
                            ('goda-%s: 作り直しに失敗しました (古いバイナリを使います): %s'):format(
                                name, err
                            ), vim.log.levels.WARN
                        )
                    end
                    return
                end
            end
        end
    end
    if changed then write_state(bin, state) end
end

--- 起動中の世代だけを見る。既定の世代は起動後に切り替わることがある。
---@return string[]
local function current_ids()
    local gen = package.loaded['_rsplug/generation']
    local gid = type(gen) == 'table' and gen.id
    if not gid then return {} end
    if gen.dir then
        -- 世代別の opt にはこの世代のリンクしかない。共有ストアの opt は列挙しない。
        local ids = {}
        for id in vim.fs.dir(gen.dir .. '/pack/_gen/opt') do
            if id:match '^%x+$' then ids[#ids + 1] = id end
        end
        table.sort(ids)
        return ids
    end
    -- 配布版の opt は全世代のパッケージが同居している。
    local manifest = vim.fn.globpath(vim.o.packpath, 'pack/*/generations/' .. gid .. '.json', true, true)[1]
    if not manifest then return {} end
    local ok, m = pcall(function() return vim.json.decode(table.concat(vim.fn.readfile(manifest), '\n')) end)
    if not ok or type(m) ~= 'table' then return {} end
    local ids = {}
    for _, e in ipairs(m.entries or {}) do
        local id = e:match '^opt/(%x+)$'
        if id then ids[#ids + 1] = id end
    end
    return ids
end

--- goda.vim の g:goda#workspace に入れる、プラグインの Go モジュールのディレクトリ。
--- 'runtimepath' のもの (読み込み済みのもの) を先に、続けて今の世代の rsplug の
--- パッケージのうち go.mod を持つもの (遅延でまだ読み込んでいないものも)。
---
--- なぜ要るか: g:goda#workspace が無いと、goda.vim は 'runtimepath' に無いプラグインを
--- packpath の pack/*/opt/* (とその隣) から探す。配布版の pack/_gen/opt には前の世代
--- (最大64) のパッケージも並ぶので、遅延でまだ読んでいないプラグインは古い世代のもの
--- (名前順で最初のもの) でビルドされてしまう。これを今の世代だけに絞る。
--- goda.vim の lua_before で設定する (lib.toml)。世代が分からなければ nil
--- (設定しない: goda.vim の既定の探し方)。
---@return string[]?
function M.workspace()
    local gen = package.loaded['_rsplug/generation']
    local ids = current_ids()
    if type(gen) ~= 'table' or not gen.root or #ids == 0 then return nil end
    local dirs, seen = {}, {}
    local function add(dir)
        dir = vim.fs.normalize(vim.fn.fnamemodify(vim.fn.expand(dir), ':p'))
        if not vim.uv.fs_stat(dir .. '/go.mod') then return end
        -- packadd が実体を返した場合も世代側のリンクと二重に登録しない。
        local key = gen.dir and vim.uv.fs_realpath(dir) or dir
        if not seen[key] then
            seen[key] = true
            dirs[#dirs + 1] = dir
        end
    end
    for _, dir in ipairs(vim.opt.runtimepath:get()) do add(dir) end
    for _, id in ipairs(ids) do add((gen.dir or gen.root) .. '/pack/_gen/opt/' .. id) end
    return dirs
end

--- goda.vim の設定型プラグインのバイナリのうち、無いもの・古いものを作り直す。
--- 今の世代の rsplug のパッケージから goda.vim 本体 (autoload/goda/configured.vim) と、
--- autoload/goda_{name}.vim に goda_{name}#build() を持つプラグインを探し、本体を先に、
--- rsplug と同じ手順 (lua_before → packadd → lua_after) で読み込む。
--- lua_after の rebuild_if_moved が場所の変化を、ここでは goda#outdated() がソースの変化を見る。
--- watch_rebuild() が立てる裏の headless Neovim (_rebuild_child) から呼ぶ。失敗が無ければ true。
---@return boolean
function M.build_stale()
    local function say(msg) io.stdout:write(msg .. '\n') end
    local ok_all = true
    local cores, plugins = {}, {} -- 読み込む id (goda.vim 本体、設定型プラグイン)
    local names = {}
    local gen = package.loaded['_rsplug/generation']
    for _, id in ipairs(current_ids()) do
        local dir = gen.dir and (gen.dir .. '/pack/_gen/opt/' .. id)
            or vim.fn.globpath(vim.o.packpath, 'pack/*/opt/' .. id, true, true)[1]
        if dir then
            if vim.uv.fs_stat(dir .. '/autoload/goda/configured.vim') then cores[#cores + 1] = id end
            local found = false
            for _, f in ipairs(vim.fn.glob(dir .. '/autoload/goda_*.vim', true, true)) do
                local name = vim.fn.fnamemodify(f, ':t:r'):gsub('^goda_', '')
                local ok, body = pcall(vim.fn.readfile, f)
                if ok and table.concat(body, '\n'):find('function! goda_' .. name .. '#build(', 1, true) then
                    names[#names + 1] = name
                    found = true
                end
            end
            if found then plugins[#plugins + 1] = id end
        end
    end
    if #cores == 0 then
        say 'goda: goda.vim が rsplug の今の世代に無い'
        return #names == 0
    end
    for _, id in ipairs(vim.list_extend(cores, plugins)) do
        local ok, err = pcall(require '_rsplug'.packadd, id)
        if not ok then
            say(('goda: %s を読み込めません: %s'):format(id, err))
            ok_all = false
        end
    end
    for _, name in ipairs(names) do
        if vim.g['goda_' .. name .. '#binary'] then
            say(('goda-%s: 自分で作るバイナリ (g:goda_%s#binary) なので飛ばす'):format(name, name))
        else
            local bin = vim.fs.joinpath(vim.fn.stdpath 'cache', 'goda-' .. name, 'goda-' .. name)
            local reason
            if vim.fn.executable(bin) ~= 1 then
                reason = 'バイナリが無い'
            else
                local ok, outdated = pcall(vim.fn['goda#outdated'], bin)
                if not ok then
                    say(('goda-%s: 古いか確かめられない: %s'):format(name, outdated))
                    ok_all = false
                elseif outdated == 1 then
                    reason = 'ソースが新しい'
                end
            end
            if reason then
                say(('goda-%s: %sので作り直す'):format(name, reason))
                local ok, err = pcall(vim.fn['goda_' .. name .. '#build'])
                if ok then
                    record(bin, vim.fs.joinpath(vim.fs.dirname(bin), 'go.work'))
                    say(('goda-%s: 作り直した'):format(name))
                else
                    say(('goda-%s: 作り直しに失敗: %s'):format(name, err))
                    ok_all = false
                end
            else
                say(('goda-%s: 新しい'):format(name))
            end
        end
    end
    return ok_all
end

--- 設定モジュールの置き場所 (dotfiles の config/goda-*)。
local CONFIG_ROOT = vim.fn.expand '~/.config/mise/config'

--- 親では公開先、子では実際に読み込んだ世代を使う。設定モジュールの
--- Go のソースは場所・大きさ・時刻で比較し、中身の比較は build_stale() に任せる。
---@param id? string
---@return string
local function signature(id)
    if not id then
        local gen = package.loaded['_rsplug/generation']
        local link = type(gen) == 'table' and gen.root and vim.uv.fs_readlink(gen.root .. '/init.lua')
        -- generations/<id>/init.lua と、配布版の generations/<id>.lua。
        id = link and (link:match('/([^/]+)/init%.lua$') or vim.fn.fnamemodify(link, ':t:r'))
    end
    local parts = { 'gen\0' .. (id or '') }
    for _, dir in ipairs(vim.fn.glob(CONFIG_ROOT .. '/goda-*', true, true)) do
        for path, t in vim.fs.dir(dir, { depth = 4, skip = function (d) return d ~= '.git' end }) do
            local name = path:match '[^/]*$'
            if t == 'file' and (name:match '%.go$' or name == 'go.mod' or name == 'go.sum') then
                local st = vim.uv.fs_stat(dir .. '/' .. path)
                if st then
                    parts[#parts + 1] = ('%s/%s\0%d\0%d.%d'):format(
                        dir, path, st.size, st.mtime.sec, st.mtime.nsec)
                end
            end
        end
    end
    table.sort(parts)
    return vim.fn.sha256(table.concat(parts, '\n'))
end

local SIG = vim.fs.joinpath(vim.fn.stdpath 'cache', 'goda-rebuild.sig')
local LOCK = vim.fs.joinpath(vim.fn.stdpath 'cache', 'goda-rebuild.lock')
local LOG = vim.fs.joinpath(vim.fn.stdpath 'log', 'goda-rebuild.log')

--- 作り直しの印を取る (同時に開いている別の Neovim と重ならないように)。
--- 取った Neovim が死んでいれば取り直す。pid がまだ無いのは、取った直後で書く前のこと
--- (rsplug の新しい世代は開いている Neovim 全部が同時に拾う) なので、古くなければ取られているとみなす。
---@return boolean
local function lock()
    for _ = 1, 2 do
        if vim.uv.fs_mkdir(LOCK, 448) then
            pcall(vim.fn.writefile, { tostring(vim.uv.os_getpid()) }, LOCK .. '/pid')
            return true
        end
        local ok, lines = pcall(vim.fn.readfile, LOCK .. '/pid')
        local pid = ok and tonumber(lines[1])
        if pid then
            if vim.uv.kill(pid, 0) == 0 then return false end
        else
            local stat = vim.uv.fs_stat(LOCK)
            if stat and os.time() - stat.mtime.sec < 60 then return false end
        end
        vim.fn.delete(LOCK, 'rf')
    end
    return false
end

local function unlock()
    vim.fn.delete(LOCK, 'rf')
end

local running, pending = false, false

--- 裏の headless Neovim の中身: build_stale() を流し、うまくいけば印を残す。
--- 作り直しの印 (LOCK) を外すのもここ (立てた Neovim が先に閉じても最後まで流れるように)。
function M._rebuild_child()
    local ok = M.build_stale()
    local gen = package.loaded['_rsplug/generation']
    if ok and type(gen) == 'table' and gen.id and vim.env.GODA_REBUILD_SIG then
        -- 起動中に公開先や設定が変わっても、別の世代に完了印を付けない。
        local valid, actual = pcall(signature, gen.id)
        if valid and actual == vim.env.GODA_REBUILD_SIG then
            pcall(vim.fn.writefile, { actual }, SIG)
        end
    end
    unlock()
    vim.cmd(ok and 'qa!' or 'cq')
end

--- 前の作り直しから印が変わっていれば、裏の headless Neovim で build_stale() を流す。
--- 裏の Neovim は今公開されている世代で起動するので、この Neovim が古い世代でも
--- 新しい世代のソースで作り直す。この Neovim を閉じても止まらない (detach)。
--- 出力は stdpath('log')/goda-rebuild.log に。
local function rebuild()
    if running then
        pending = true
        return
    end
    local sig = signature()
    local ok, prev = pcall(vim.fn.readfile, SIG)
    if ok and prev[1] == sig then return end
    if not lock() then return end -- 別の Neovim が作り直している
    running = true
    local log = io.open(LOG, 'a')
    if log then
        log:write(('== %s\n'):format(os.date '%F %T'))
        log:close()
    end
    local ok_spawn, proc = pcall(vim.system, {
        'sh', '-c', 'exec "$0" --headless -c "lua require(\'workarounds.goda_rsplug\')._rebuild_child()" >>"$1" 2>&1',
        vim.v.progpath, LOG,
    }, {
        -- 親の明示指定を引き継ぐと、公開先とは別の世代を作り直してしまう。
        env = { GODA_REBUILD_CHILD = '1', GODA_REBUILD_SIG = sig, RSPLUG_GENERATION = '' },
        detach = true,
    }, vim.schedule_wrap(function (res)
        running = false
        if res.code ~= 0 then
            vim.notify(
                ('goda: 裏での作り直しに失敗しました (使うときに goda.vim が作り直します)。%s'):format(LOG),
                vim.log.levels.WARN
            )
        end
        if pending then
            pending = false
            rebuild()
        end
    end))
    if not ok_spawn then
        running = false
        unlock()
        return
    end
    -- 印の持ち主を裏の Neovim にする (この Neovim を閉じても、別の Neovim が横取りしない)
    pcall(vim.fn.writefile, { tostring(proc.pid) }, LOCK .. '/pid')
end

--- goda.vim 系のバイナリを裏で作り直す仕組みを立てる。goda.vim の lua_start (lib.toml) から呼ぶ。
--- - 起動したとき: 前の作り直しから世代か設定モジュールが変わっていれば流す。
--- - 開いている間: rsplug の新しい世代の公開と、設定モジュール (config/goda-*) への書き込みを拾う
---   (エディタの保存、git pull、別のマシンからの書き込みも)。続けて書いたときは 2 秒待って 1 回。
--- UI の無い Neovim (スクリプトや、ここが立てる裏の Neovim) では何もしない。
function M.watch_rebuild()
    if vim.env.GODA_REBUILD_CHILD then return end
    vim.api.nvim_create_autocmd('VimEnter', {
        group = vim.api.nvim_create_augroup('goda_rebuild', {}),
        once = true,
        callback = function ()
            if #vim.api.nvim_list_uis() == 0 then return end
            local timer = assert(vim.uv.new_timer())
            local function soon()
                timer:start(2000, 0, vim.schedule_wrap(rebuild))
            end
            local ok, rsplug = pcall(require, 'rsplug')
            if ok then rsplug.watch(soon) end
            for _, dir in ipairs(vim.fn.glob(CONFIG_ROOT .. '/goda-*', true, true)) do
                local event = vim.uv.new_fs_event()
                if event then
                    event:start(dir, {}, function (err) if not err then soon() end end)
                end
            end
            vim.defer_fn(rebuild, 1000)
        end,
    })
end

return M
