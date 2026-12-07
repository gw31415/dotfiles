-- goda-filer.vim が開くバッファと名前を決め、その名前のバッファを読む (User GodaFilerOpen と BufReadCmd。nvim_rsplug/filer.toml で登録する)。
-- goda-filer は名前を決めず、spec を開きたいときにこのイベントを出すだけ (2026-12-07 Ama。
-- 開いているファイルの名前と goda-filer の URL 風の名前の対応はまだ設計していないので、全部ここに置く)。
--   - Git の変更の一覧 (gitstatus: のドメイン): gitstatus://~/src/proj: (その下は gitstatus://~/src/proj:sub)。
--     :edit gitstatus:// で作業ディレクトリの、gitstatus://~/src/proj・gitstatus://. でそのディレクトリの作業ツリーを開く。
--   - ほかのディレクトリ: goda-filer://spec (new のときは "spec (2)" から)。
--   - ローカルのパスのあるファイル: そのパスを作業ディレクトリからの相対パス (シンボリックリンクは実体で比べる。無理なら ~ から) で :edit。
--   - ローカルのパスの無いファイル (rclone のリモート、アーカイブの中): goda-filer-file://spec。
local M = {}

-- 名前の頭と、名前の残り ("spec (n)" の " (n)" は除いたもの) から開くものを決める読み方。
-- dir は goda_filer#open、それ以外は goda_filer#open_file に渡す spec。
M.schemes = {
    {
        prefix = 'gitstatus://',
        spec = function (rest)
            -- 作業ツリーの中のディレクトリは絶対パスか ~ から (goda-filer.vim の docs/gitstatus.md)。
            -- 空なら作業ディレクトリ、相対パスは作業ディレクトリから。
            local path, sub = rest:match('^([^:]*)(.*)$')
            if path == '' then
                path = vim.fn.getcwd()
            elseif not path:find('^[/~]') then
                path = vim.fn.fnamemodify(path, ':p'):gsub('(.)/$', '%1')
            end
            return 'gitstatus:' .. path .. sub
        end,
        dir = true,
    },
    { prefix = 'goda-filer://', spec = function (rest) return rest end, dir = true },
    { prefix = 'goda-filer-file://', spec = function (rest) return rest end },
}

local function scheme_of(name)
    for _, s in ipairs(M.schemes) do
        if vim.startswith(name, s.prefix) then return s, name:sub(#s.prefix + 1) end
    end
end

-- name がここで読む名前か。
function M.handles(name)
    return scheme_of(name) ~= nil
end

-- data: {spec, dir, new, reuse, local_path, name}。今のウィンドウに開く。
function M.open(data)
    local name
    if data.dir then
        local base
        local git = data.spec:match('^gitstatus:(.*)$')
        if git then
            -- ホームの下は ~ から書く (名前が短く、別のマシンの同じ場所でも読める)
            local home = vim.uv.os_homedir()
            if home and (git == home or vim.startswith(git, home .. '/') or vim.startswith(git, home .. ':')) then
                git = '~' .. git:sub(#home + 1)
            end
            base = 'gitstatus://' .. git
        else
            base = 'goda-filer://' .. data.spec
        end
        name = base
        local n = 1
        while data.new and vim.fn.bufexists(name) == 1 do
            n = n + 1
            name = ('%s (%d)'):format(base, n)
        end
        if data.reuse and vim.fn.bufexists(name) == 0 then
            return M.reuse(data.reuse, data.spec, name)
        end
    elseif data.local_path then
        name = vim.fn.fnamemodify(data.local_path, ':~:.')
        -- 作業ディレクトリやパスにシンボリックリンクが挟まると (Mac の /tmp は /private/tmp) :. が効かないので、
        -- 実体のパスどうしで相対にする。
        if name:find('^[/~]') and vim.fs.relpath then
            local real, cwd = vim.uv.fs_realpath(data.local_path), vim.uv.fs_realpath(vim.fn.getcwd())
            local rel = real and cwd and vim.fs.relpath(cwd, real)
            if rel then
                name = rel
            end
        end
    else
        name = 'goda-filer-file://' .. data.spec
    end
    vim.cmd.edit(vim.fn.fnameescape(name))
end

-- ファイラの中での移動 (<CR>・親へ) で、編集の無い今のファイラのバッファ buf (data.reuse) に spec を読み直し、
-- 名前を name に変える。移動でバッファを増やさない (外から開くときは goda-filer が reuse を渡さず、別のバッファになる)。
-- 読めなければ元のまま。keepalt で # は動かさない。:file は古い名前の読まれていないバッファを残すので消す。
function M.reuse(buf, spec, name)
    local old = vim.api.nvim_buf_get_name(buf)
    if require 'goda_filer'.open(spec, { buf = buf }) ~= buf then return end
    vim.api.nvim_buf_call(buf, function () vim.cmd('keepalt file ' .. vim.fn.fnameescape(name)) end)
    vim.b[buf].filer_route_read = true
    for _, b in ipairs(vim.api.nvim_list_bufs()) do
        if b ~= buf and vim.api.nvim_buf_get_name(b) == old and not vim.api.nvim_buf_is_loaded(b) then
            vim.api.nvim_buf_delete(b, { force = true })
        end
    end
    vim.cmd.buffer(buf)
end

-- 上の名前のバッファ buf に、名前の指すものを読む (BufReadCmd)。ほかの名前なら false。
function M.read(buf)
    local s, rest = scheme_of(vim.api.nvim_buf_get_name(buf))
    if not s then return false end
    local spec = s.spec((rest:gsub(' %(%d+%)$', '')))
    vim.fn[s.dir and 'goda_filer#open' or 'goda_filer#open_file'](spec, { buf = buf })
    vim.b[buf].filer_route_read = true
    return true
end

-- セッションの復元 (ZR の :restart も) は、ウィンドウに出ていた goda-filer のバッファを
-- (buftype が acwrite なので) :edit ではなく :enew と :file で名前だけ付けて戻すので、BufReadCmd が走らず空のままになる。
-- 隠れていたものは :badd で読まずに置かれ、入ったときに BufReadCmd が読む。
-- ウィンドウに出ていてまだ読んでいないものをここで読む (SessionLoadPost)。
function M.restore()
    for _, win in ipairs(vim.api.nvim_list_wins()) do
        local buf = vim.api.nvim_win_get_buf(win)
        if not vim.b[buf].filer_route_read and scheme_of(vim.api.nvim_buf_get_name(buf)) then
            vim.api.nvim_win_call(win, function () M.read(buf) end)
        end
    end
end

return M
