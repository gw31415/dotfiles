-- goda-filer の保存できない編集 (同じ場所に2行など) を出す言語サーバー (goda-filer の組み込みプラグイン plugins/lsp) のクライアント。
-- サーバーは goda-filer の Go のプロセスの中で立ち、$GODA_FILER_LSP の Unix ソケットで待つ。
-- 変数と、つなぐ vim.lsp.start (vim.lsp.enable はファイラのバッファにつながない) は nvim_rsplug/filer.toml の lua_start。
local path = (vim.env.GODA_FILER_LSP or ''):gsub('^unix:', '')
return {
    cmd = vim.lsp.rpc.connect(path),
    filetypes = { 'goda_filer' },
}
