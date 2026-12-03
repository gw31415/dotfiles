-- shebang が deno のファイルを typescript にする。
-- 拡張子が無いファイルが対象なので、ほかで判定できなかったとき (filetype が空か、
-- 先頭が # のファイルに付く conf のとき) だけ見る。
-- vim.filetype.add の pattern ('.*') でも書けるが、pattern を足すと Neovim が全パターンを
-- 並べ直すので起動が 2ms ほど延びる。filetype.lua の判定の後に走る autocmd にしている。
vim.api.nvim_create_autocmd({ 'BufReadPost', 'BufNewFile' }, {
    group = vim.api.nvim_create_augroup('filetypedetect_deno_shebang', {}),
    callback = function (args)
        local ft = vim.bo[args.buf].filetype
        if ft ~= '' and ft ~= 'conf' then return end

        local shebang = vim.api.nvim_buf_get_lines(args.buf, 0, 1, false)[1]
        if not shebang or shebang:sub(1, 2) ~= '#!' then return end
        shebang = shebang:gsub('%s+', ' ')

        local idx_space = shebang:find ' '
        local path = shebang:sub(3, idx_space and idx_space - 1 or nil)
        local is_deno
        if path == '/usr/bin/env' then
            is_deno = vim.startswith(shebang, '#!/usr/bin/env deno')
                or vim.startswith(shebang, '#!/usr/bin/env -S deno')
        else
            is_deno = vim.fs.basename(path) == 'deno'
        end
        if is_deno then
            vim.bo[args.buf].filetype = 'typescript'
        end
    end,
})
