-- goda-filer.vim のアイコンのプラグイン (core はアイコンを持たない)。
-- 'runtimepath' の lua/goda_filer/plugins/*.lua を goda-filer が見つけて使う。
-- 項目を描くときに初めて呼ばれるので、mini.icons もそのとき読む。
-- 開いたディレクトリ (空のものも) は輪郭だけの開いたフォルダ 󰷏 (nf-md-folder_open_outline) にし、
-- 塗りつぶしの閉じたフォルダと見分ける (2026-12-07 Ama。fyler の 󰝰 は塗りつぶしで見分けにくかった)。
return {
    icon = function (e)
        -- gitlog: のコミット (nf-oct-git_commit。2026-12-08 まで goda-filer が付けていたもの)
        if e.kind == 'commit' then return '\u{f417}', 'GodaFilerGitHash' end
        if not _G.MiniIcons then require 'mini.icons'.setup() end
        local icon, hl = MiniIcons.get(e.dir and 'directory' or 'file', e.name)
        if e.dir and e.open then return '󰷏', hl end
        return icon, hl
    end,
}
