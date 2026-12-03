-- #offset! で開始位置が行末を越えたとき、次の行の先頭に繰り上げる。
--
-- なぜ要るか:
--   kakehashi 用の queries/toml/injections.scm は、''' 直後の改行を範囲から外すために
--   開始の列 offset を行末より先まで進める (kakehashi の仕様で行 offset は使えない)。
--   Neovim の #offset! は同じ行の列として足すだけなので、開始位置が行の長さを越えた
--   不正な点になり、injection した Lua の構文木が空になる (ibl のスコープが効かない)。
--   この file でその点を (次の行, 0 列) に直し、同じ injections.scm を両方で使えるようにする。
--
-- 何をするか:
--   組み込みの offset! を置き換える。開始位置が行の長さ以内なら組み込みと同じ。
--   越えるときだけ、行末の改行を 1 文字として数えながら次の行へ繰り上げた range を
--   metadata に設定する。
--   Neovim 本体の #offset! が行を跨ぐ繰り上げをするようになったら消してよい。
local M = {}

function M.setup()
    vim.treesitter.query.add_directive('offset!', function (match, _, source, pred, metadata)
        local id = pred[2]
        local nodes = match[id]
        if not nodes or #nodes == 0 then return end
        metadata[id] = metadata[id] or {}
        local offset = { pred[3] or 0, pred[4] or 0, pred[5] or 0, pred[6] or 0 }
        metadata[id].offset = offset

        if type(source) ~= 'number' then return end
        local node = nodes[1]
        local sr, sc, er, ec = node:range()
        sr, sc, er, ec = sr + offset[1], sc + offset[2], er + offset[3], ec + offset[4]
        local last = vim.api.nvim_buf_line_count(source) - 1
        local moved = false
        while sr < last do
            local line = vim.api.nvim_buf_get_lines(source, sr, sr + 1, false)[1] or ''
            if sc <= #line then break end
            sc = sc - #line - 1
            sr = sr + 1
            moved = true
        end
        if moved and (sr < er or (sr == er and sc <= ec)) then
            metadata[id].range = { sr, sc, er, ec }
        end
    end, { force = true, all = true }
    )
end

return M
