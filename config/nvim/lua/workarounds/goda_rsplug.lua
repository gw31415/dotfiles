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
--   goda.vim 本体がこの判定を持ったら、このモジュールごと消してよい。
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

return M
