-- goda-filer の gitstatus: (変更の一覧) のバッファで、行の頭の状態2文字 (XY。空きは .) を書き換える
-- オペレータ。< でステージ、> でステージを外す (gin.vim の GinStatus の <<・>> と同じ向き)。
-- 書き換えるのは文字だけで、保存 (:w) したときに goda-filer が git を動かす。行は動かない。
-- 割り当ては after/ftplugin/goda_filer.lua (gitstatus: のバッファだけ)。
local M = {}

-- 行き来するコミットの見え方 (goda-filer.vim の plugins/gitlog。spec は /repo:rev:dir でドメインだけが違う)。
local other_view = { gittree = 'gitdiff', gitdiff = 'gittree' }

local function letter(c)
    return c ~= '.' and c ~= '?'
end

local function conflict(x, y)
    return x == 'U' or y == 'U' or (x == 'A' and y == 'A') or (x == 'D' and y == 'D')
end

-- ステージした後の2文字。変わらなければ nil。
local function staged(x, y)
    if x == '?' and y == '?' then return 'A.' end
    if conflict(x, y) then return 'M.' end
    if y == '.' then return nil end
    -- .M → M.、MM → M. (残りもステージする)
    return (letter(x) and x or y) .. '.'
end

-- ステージを外した後の2文字。変わらなければ nil。
local function unstaged(x, y)
    if not letter(x) or conflict(x, y) then return nil end
    -- 新しく足したファイルは、外すと未追跡に戻る (一覧で ?? と出るのと同じ文字にする)
    if x == 'A' and y ~= 'D' then return '??' end
    -- M. → .M、MM → .M
    if y == '.' then
        y = (x == 'M' or x == 'D' or x == 'T') and x or '.'
    end
    return '.' .. y
end

-- first から last の行 (ディレクトリの行は中の行も) の文字を fn で書き換える。
-- 行の文字は項目のラベル (状態の2文字) なので、goda-filer の set_label で書き換える (取り消せる変更)。
local function apply(fn, first, last)
    local filer = require 'goda_filer'
    local buf = vim.api.nvim_get_current_buf()
    local entries = filer.entries(buf)
    -- 範囲のディレクトリの中の行まで広げる (その下の spec を持つ行)
    for _, e in ipairs(entries) do
        if e.dir and e.lnum >= first and e.lnum <= last then
            for _, x in ipairs(entries) do
                if vim.startswith(x.spec, e.spec .. '/') then last = math.max(last, x.lnum) end
            end
        end
    end
    for _, e in ipairs(entries) do
        local label = e.lnum >= first and e.lnum <= last and not e.dir and filer.label(buf, e.lnum)
        if label and #label == 2 then
            local new = fn(label:sub(1, 1), label:sub(2, 2))
            if new and new ~= label then filer.set_label(buf, e.lnum, new) end
        end
    end
end

local op = require 'operator'

M.stage = op.create(function (_, first, last) apply(staged, first, last) end, { stay_cursor = true })
M.unstage = op.create(function (_, first, last) apply(unstaged, first, last) end, { stay_cursor = true })

-- gitstatus: のバッファの項目のローカルのパス。作業ツリーで消えたファイルは local_path が無いので、
-- spec (gitstatus:/top:sub/file) から作る。
local function git_path(e)
    if e.local_path then return e.local_path end
    local top, rel = e.spec:match('^gitstatus:([^:]*):(.*)$')
    return top and (rel == '' and top or top .. '/' .. rel) or nil
end

-- ローカルのファイラ (local:) と、同じ場所の Git の変更の一覧 (gitstatus:) を行き来する (gs。2026-12-07 Ama)。
-- どちらもそのウィンドウのルートのディレクトリを基準にする (カーソルの項目ではない。2026-12-07 Ama):
-- local: からはルートを含む作業ツリーの一覧を、gitstatus: からはその一覧のルート (作業ツリーの根か、その下の
-- 開いたディレクトリ) を開く。カーソルは同じファイルの行に置く (一覧に無ければ先頭)。
-- ghq: で入ったリポジトリ (ghq:/絶対パス。中身はローカルのバックエンド) も local: と同じに扱い、gitstatus: から
-- 戻るときは来た spec に戻る (ウィンドウに覚える。2026-12-10 Ama が「ghq に戻れない」)。
function M.toggle()
    local filer = require 'goda_filer'
    local buf = vim.api.nvim_get_current_buf()
    local st = filer.info(buf)
    if not st then return end
    -- コミットのツリー全体 (gittree:) と変わったファイルだけ (gitdiff:) は、同じ場所の spec のドメインを
    -- 書き換えて行き来する (別の見え方はプラグインではなくここで決める。2026-12-07 Ama)。
    local domain = st.spec:match '^(%w+):'
    if other_view[domain] then return M.toggle_commit(st.spec, domain) end
    local e = filer.entry()
    local target, path
    if M.is_git(buf) then
        path = e and git_path(e)
        local root = git_path { spec = st.spec }
        if not root then return end
        local from = vim.w.filer_git_from
        local real = function(p) return vim.uv.fs_realpath(p) or p end
        target = from and real(from.dir) == real(root) and from.spec or 'local:' .. root
    elseif st.backend == 'local' and st.local_path then
        path = e and e.local_path
        target = 'gitstatus:' .. st.local_path
        vim.w.filer_git_from = { dir = st.local_path, spec = st.spec }
    else
        return vim.notify('gs は local:・gitstatus:・gittree:・gitdiff: のファイラで使う', vim.log.levels.WARN)
    end
    local new = vim.fn['goda_filer#open'](target)
    if new == vim.NIL or new == nil or not path then return end
    local real = vim.uv.fs_realpath(path) or path
    for lnum = 1, vim.api.nvim_buf_line_count(new) do
        local o = filer.entry(new, lnum)
        local p = o and (o.local_path or (M.is_git(new) and git_path(o)))
        if p and (p == path or (vim.uv.fs_realpath(p) or p) == real) then
            vim.api.nvim_win_set_cursor(0, { lnum, 0 })
            return
        end
    end
end

-- dir (コミット rev の中のディレクトリ) が rev で変わったか。最初のコミットは全部変わったものとする。
local function changed_in(repo, rev, dir)
    local out = vim.system({ 'git', '-C', repo, 'diff', '--name-only', rev .. '^', rev, '--', dir }, { text = true }):wait()
    return out.code ~= 0 or vim.trim(out.stdout) ~= ''
end

-- gittree: と gitdiff: を行き来する。ルートのディレクトリは同じ場所 (変わったファイルだけの方に無ければ
-- コミットの根)、カーソルは同じ項目の行に置く (無ければ先頭)。
function M.toggle_commit(spec, domain)
    local filer = require 'goda_filer'
    local to = other_view[domain]
    local rest = spec:sub(#domain + 2)
    local repo, rev, dir = rest:match '^([^:]*):([^:]*):?(.*)$'
    if not repo then return end
    local target = to .. ':' .. rest
    if to == 'gitdiff' and dir ~= '' and not changed_in(repo, rev, dir) then
        target = to .. ':' .. repo .. ':' .. rev .. ':'
    end
    local e = filer.entry()
    local want = e and (to .. ':' .. e.spec:sub(#domain + 2))
    local new = vim.fn['goda_filer#open'](target)
    if new == vim.NIL or new == nil or not want then return end
    for lnum = 1, vim.api.nvim_buf_line_count(new) do
        local o = filer.entry(new, lnum)
        if o and o.spec == want then
            vim.api.nvim_win_set_cursor(0, { lnum, 0 })
            return
        end
    end
end

-- buf が gitstatus: のファイラか。
function M.is_git(buf)
    local st = require 'goda_filer'.info(buf)
    return st ~= nil and st.labeled and st.domain == 'gitstatus'
end

return M
