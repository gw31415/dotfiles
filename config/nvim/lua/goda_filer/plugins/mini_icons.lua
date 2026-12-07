-- goda-filer.vim のアイコンのプラグイン (core はアイコンを持たない)。
-- 'runtimepath' の lua/goda_filer/plugins/*.lua を goda-filer が見つけて使う。
-- 項目を描くときに初めて呼ばれるので、mini.icons もそのとき読む。
return {
    icon = function (e)
        if not _G.MiniIcons then require 'mini.icons'.setup() end
        return MiniIcons.get(e.dir and 'directory' or 'file', e.name)
    end,
}
