-- nvim-bqf のプレビューの treesitter ハイライトを有効にするための shim。
-- bqf は `require 'nvim-treesitter.parsers'` が成功したときだけ treesitter を使い、
-- 返り値に get_parser が無ければ (nvim-treesitter main 相当) vim.treesitter だけで色付けする。
-- nvim-treesitter は入れていない (パーサとクエリは kakehashi と共有、init_lazy.lua 参照) ので、
-- 空のモジュールを置いて標準の vim.treesitter を使わせる。
return {}
