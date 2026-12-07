-- goda-filer.vim が開くバッファと名前を決める (User GodaFilerOpen。nvim_rsplug/filer.toml で登録する)。
-- goda-filer は名前を決めず、spec を開きたいときにこのイベントを出すだけ (2026-12-07 Ama。
-- 開いているファイルの名前と goda-filer の URL 風の名前の対応はまだ設計していないので、全部ここに置く)。
--   - ディレクトリ: goda-filer://spec (new のときは "spec (2)" から)。filer.toml の BufReadCmd が読む。
--   - ローカルのパスのあるファイル: そのパスを作業ディレクトリからの相対パス (シンボリックリンクは実体で比べる。無理なら ~ から) で :edit。
--   - ローカルのパスの無いファイル (rclone のリモート、アーカイブの中): goda-filer-file://spec。
local M = {}

-- data: {spec, dir, new, local_path, name}。今のウィンドウに開く。
function M.open(data)
    local name
    if data.dir then
        name = 'goda-filer://' .. data.spec
        local n = 1
        while data.new and vim.fn.bufexists(name) == 1 do
            n = n + 1
            name = ('goda-filer://%s (%d)'):format(data.spec, n)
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

return M
