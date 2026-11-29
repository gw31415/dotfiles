-- `:` の補完候補を Neovim 標準のコマンドライン補完 (getcompletion(..., 'cmdline')) から返す、
-- Neovim 内で動く LSP サーバ。laser.nvim は LSP の補完しか扱わないため、laser の `:` 補完
-- (scratch バッファ untitled://laser-cmdline/vim) にこのサーバを付けて候補源にする。
-- vimls と違い、ユーザー定義コマンドや、引数位置でのコマンドごとの候補
-- (ファイル、オプション名と値、ハイライト名、ヘルプタグなど) も出る。
local M = {}

M.name = 'cmdline'

---@param before string コマンドラインのカーソルより前
---@return lsp.CompletionItem[]
local function items_for(before)
	local ok, words = pcall(vim.fn.getcompletion, before, 'cmdline')
	if not ok then
		return {}
	end
	local col = #before
	-- 候補が置き換えるのは最後の単語の中の、候補の先頭と一致する最長の末尾
	-- (`e ~/.co` → `~/.co`、`set ft=l` → `l`)。一致しなければカーソル位置に挿入する。
	local word_start = (before:match '^.*()%s' or 0) + 1
	local items = {}
	for i, word in ipairs(words) do
		local lower = word:lower()
		local start = col
		for j = word_start, col do
			if vim.startswith(lower, before:sub(j):lower()) then
				start = j - 1
				break
			end
		end
		items[i] = {
			label = word,
			-- getcompletion の並び順を保つ
			sortText = ('%06d'):format(i),
			textEdit = {
				newText = word,
				range = {
					start = { line = 0, character = start },
					['end'] = { line = 0, character = col },
				},
			},
		}
	end
	return items
end

---@param dispatchers vim.lsp.rpc.Dispatchers
---@return vim.lsp.rpc.PublicClient
local function server(dispatchers)
	local closing = false
	local request_id = 0
	local handlers = {
		initialize = function()
			return {
				capabilities = {
					completionProvider = {},
					positionEncoding = 'utf-8',
					-- 本文はバッファから直接読むので同期は不要
					textDocumentSync = 0,
				},
				serverInfo = { name = M.name },
			}
		end,
		['textDocument/completion'] = function(params)
			local bufnr = vim.uri_to_bufnr(params.textDocument.uri)
			local line = vim.api.nvim_buf_get_lines(bufnr, 0, 1, false)[1] or ''
			-- 入力のたびに候補が変わる (引数の種類も変わる) ので毎回取り直させる
			return { isIncomplete = true, items = items_for(line:sub(1, params.position.character)) }
		end,
		shutdown = function()
			return vim.NIL
		end,
	}
	return {
		request = function(method, params, callback, notify_reply_callback)
			request_id = request_id + 1
			local id = request_id
			vim.schedule(function()
				local handler = handlers[method]
				if handler then
					callback(nil, handler(params))
				else
					callback({ code = -32601, message = 'method not found: ' .. method }, nil)
				end
				if notify_reply_callback then
					notify_reply_callback(id)
				end
			end)
			return true, id
		end,
		notify = function(method)
			if method == 'exit' then
				closing = true
				dispatchers.on_exit(0, 15)
			end
			return true
		end,
		is_closing = function()
			return closing
		end,
		terminate = function()
			closing = true
		end,
	}
end

function M.setup()
	vim.lsp.config(M.name, {
		cmd = server,
		filetypes = { 'vim' },
		-- laser の `:` 用 scratch バッファにだけ付ける
		root_dir = function(bufnr, on_dir)
			if vim.api.nvim_buf_get_name(bufnr):match '^untitled://laser%-cmdline/' then
				on_dir(vim.fn.stdpath 'state')
			end
		end,
	})
	vim.lsp.enable(M.name)
end

return M
