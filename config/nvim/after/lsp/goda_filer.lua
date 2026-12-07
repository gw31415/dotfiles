-- goda-filer の保存できない編集 (同じ場所に2行など) を出す言語サーバー (gw31415/goda-lsp) のクライアント。
-- サーバーは goda-filer の Go のプロセスの中で立ち、$GODA_FILER_LSP の Unix ソケットで待つ。
-- 変数と vim.lsp.enable は nvim_rsplug/filer.toml の lua_start。
local path = (vim.env.GODA_FILER_LSP or ''):gsub('^unix:', '')
return {
    cmd = vim.lsp.rpc.connect(path),
    filetypes = { 'goda_filer' },
}
