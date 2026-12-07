-- goda-filer.vim のアイコンのプラグイン (core はアイコンを持たない)。
-- 'runtimepath' の lua/goda_filer/plugins/*.lua を goda-filer が見つけて使う。
-- 項目を描くときに初めて呼ばれるので、mini.icons もそのとき読む。
-- 開いたディレクトリ (空のものも) は fyler.nvim の mini_icons と同じ 󰝰 にする (2026-12-07 Ama)。
return {
    icon = function (e)
        if not _G.MiniIcons then require 'mini.icons'.setup() end
        local icon, hl = MiniIcons.get(e.dir and 'directory' or 'file', e.name)
        if e.dir and e.open then return '󰝰', hl end
        return icon, hl
    end,
}
