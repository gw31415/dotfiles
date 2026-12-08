-- goda-filer.vim のバッファの名前の好み (g:goda_filer_bufname) と、goda-filer が読まない名前のバッファを読むもの
-- (BufReadCmd。nvim_rsplug/filer.toml で登録する)。
-- goda-filer は既定で goda-filer://spec (2つ目からは "spec (n)") の名前で開き、その名前を自分で読む
-- (2026-12-08、公開に向けて goda-filer がバッファの名前を持つようにした)。ここで変えるのは次のものだけ:
--   - Git の変更の一覧 (gitstatus: のドメイン): gitstatus://~/src/proj: (その下は gitstatus://~/src/proj:sub)。
--     :edit gitstatus:// で作業ディレクトリの、gitstatus://~/src/proj・gitstatus://. でそのディレクトリの作業ツリーを開く。
--   - ローカルのパスのあるファイル: 作業ディレクトリからの相対パス (シンボリックリンクは実体で比べる。無理なら ~ から)。
--   - ローカルのパスの無いファイル (rclone のリモート、アーカイブの中): goda-filer-file://spec。
local M = {}

-- 名前の頭と名前の残りから開くものを決める読み方。
-- dir は goda_filer#open、それ以外は goda_filer#open_file に渡す spec。
-- goda-filer:// は goda-filer が自分で読むが、rsplug の遅延読み込みでまだ読まれていないときのためにここでも読む
-- (goda_filer#open が goda-filer.vim を読み込む。読み込み後は同じバッファを2度読んでも goda-filer がそのままにする)。
M.schemes = {
    {
        prefix = 'gitstatus://',
        spec = function (rest)
            rest = rest:gsub(' %(%d+%)$', '') -- 2つ目からは "… (n)"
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
    -- 2つ目からは goda-filer://2/spec (spec はドメインの英字で始まる)
    { prefix = 'goda-filer://', spec = function (rest) return rest:match('^%d+/(%a.*)$') or rest end },
    { prefix = 'goda-filer-file://', spec = function (rest) return rest end, file = true },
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

local function numbered(base, n)
    return n > 1 and ('%s (%d)'):format(base, n) or base
end

-- g:goda_filer_bufname: t = {spec, dir, local_path, n}。nil なら goda-filer の既定 (goda-filer://spec)。
function M.bufname(t)
    if t.dir then
        local git = t.spec:match('^gitstatus:(.*)$')
        if not git then return nil end
        -- ホームの下は ~ から書く (名前が短く、別のマシンの同じ場所でも読める)
        local home = vim.uv.os_homedir()
        if home and (git == home or vim.startswith(git, home .. '/') or vim.startswith(git, home .. ':')) then
            git = '~' .. git:sub(#home + 1)
        end
        return numbered('gitstatus://' .. git, t.n)
    end
    if not t.local_path then
        return numbered('goda-filer-file://' .. t.spec, t.n)
    end
    local name = vim.fn.fnamemodify(t.local_path, ':~:.')
    -- 作業ディレクトリやパスにシンボリックリンクが挟まると (Mac の /tmp は /private/tmp) :. が効かないので、
    -- 実体のパスどうしで相対にする。
    if name:find('^[/~]') and vim.fs.relpath then
        local real, cwd = vim.uv.fs_realpath(t.local_path), vim.uv.fs_realpath(vim.fn.getcwd())
        local rel = real and cwd and vim.fs.relpath(cwd, real)
        if rel then name = rel end
    end
    return name
end

-- 上の名前のバッファ buf に、名前の指すものを読む (BufReadCmd)。ほかの名前なら false。
-- goda-filer:// はディレクトリかファイルかを goda-filer に聞いて決める。
function M.read(buf)
    local s, rest = scheme_of(vim.api.nvim_buf_get_name(buf))
    if not s then return false end
    local spec = s.spec(rest)
    if s.dir or s.file then
        vim.fn[s.dir and 'goda_filer#open' or 'goda_filer#open_file'](spec, { buf = buf })
        return true
    end
    -- goda-filer://: goda_filer#open が goda-filer.vim を読み込むまで require 'goda_filer' は無い (rsplug)。
    -- 読み込んであればディレクトリかを聞き、無ければディレクトリとして開いてみて、ファイルならそれで開き直す。
    local ok, filer = pcall(require, 'goda_filer')
    local r = ok and filer.resolve(spec)
    if r and not r.dir then
        vim.fn['goda_filer#open_file'](spec, { buf = buf })
    elseif vim.fn['goda_filer#open'](spec, { buf = buf }) == vim.NIL and not ok then
        r = require 'goda_filer'.resolve(spec)
        if r and not r.dir then vim.fn['goda_filer#open_file'](spec, { buf = buf }) end
    end
    return true
end

-- セッションの復元 (ZR の :restart も) は、ウィンドウに出ていたファイラのバッファを :enew と :file で名前だけ
-- 付けて戻すので、BufReadCmd が走らず空のままになる。goda-filer は自分の名前 (goda-filer://) のものを読み直すので、
-- ここではそれ以外の名前 (gitstatus://・goda-filer-file://) のものを読む (SessionLoadPost)。
-- 読んであるバッファにもう一度読んでも goda-filer はそのままにする。
function M.restore()
    for _, win in ipairs(vim.api.nvim_list_wins()) do
        local buf = vim.api.nvim_win_get_buf(win)
        local s = scheme_of(vim.api.nvim_buf_get_name(buf))
        if s and s.prefix ~= 'goda-filer://' then
            vim.api.nvim_win_call(win, function () M.read(buf) end)
        end
    end
end

return M
