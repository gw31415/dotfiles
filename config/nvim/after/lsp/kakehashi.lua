-- kakehashi (https://github.com/atusy/kakehashi)
-- 設定 (languageServers 等) は ~/.config/kakehashi/kakehashi.toml に一元管理されており、
-- Neovim 側はサーバの起動のみを行う。

-- 組み込みの treesitter ハイライタを止めたバッファの構文木を、表示範囲だけ更新し続ける。
-- vim.treesitter.stop() はハイライタと一緒に「描画のたびに parse する」処理も止めるため、
-- そのままだと構文木が編集に追従せず、injection (TOML 内の Lua など) も解析されない。
-- ibl・rainbow-delimiters・textobject など構文木を読むだけの機能が古い木を見てしまう。
-- 描画はせず parse だけを行う (ハイライタの on_win と同じ範囲)。
local parse_ns = vim.api.nvim_create_namespace('kakehashi.treesitter_parse')
---@type table<integer, true>
local parse_bufs = {}
vim.api.nvim_set_decoration_provider(parse_ns, {
    on_win = function (_, _, bufnr, toprow, botrow)
        if parse_bufs[bufnr] then
            local ok, parser = pcall(vim.treesitter.get_parser, bufnr, nil, { error = false })
            if ok and parser then
                pcall(parser.parse, parser, { toprow, botrow + 1 })
            end
        end
        return false
    end,
})

---@type vim.lsp.Config
return {
    cmd = { 'kakehashi' },
    on_init = function (client)
        -- semanticTokens/full/delta を使う (upstream の scripts/minimal_init.lua と同じ)
        client.server_capabilities.semanticTokensProvider.range = false
        -- WORKAROUND: pull 診断を無効化し push のみに一本化する。
        -- kakehashi が pull と push で同じ診断を返さなくなったら消す。
        -- kakehashi は pull 応答と push 通知の両方に同じ診断を載せるが、
        -- Neovim 0.11+ は両者を別名前空間
        -- (nvim.lsp.<name>.<id> と nvim.lsp.<name>.<id>.<pull_id>) に格納するため
        -- そのままだと全診断が2重表示になる。kakehashi の push は下流の
        -- pull 非対応サーバ (taplo 等) の分もマージ済みのため、push 残しが安全。
        client.server_capabilities.diagnosticProvider = nil
    end,
    on_attach = function (_, bufnr)
        -- kakehashi (Tree-sitter) がハイライトを担うため、最初のトークン受信で
        -- 組み込みのハイライトを停止して二重ハイライトを避ける。
        -- kakehashi がパーサを持たない言語ではトークンが来ないため、
        -- 従来どおり treesitter / syntax のハイライトが使われる。
        vim.api.nvim_create_autocmd('LspTokenUpdate', {
            buffer = bufnr,
            once = true,
            callback = function ()
                vim.opt_local.syntax = 'OFF'
                vim.treesitter.stop(bufnr)
                parse_bufs[bufnr] = true
            end
        })
        vim.api.nvim_create_autocmd('BufWipeout', {
            buffer = bufnr,
            once = true,
            callback = function ()
                parse_bufs[bufnr] = nil
            end
        })
    end
}
