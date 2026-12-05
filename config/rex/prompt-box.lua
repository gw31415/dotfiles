-- Rex の入力欄 (init.lua の prompt_box) の Neovim 側。
-- nvim を普段の設定で起動したあと、`+lua dofile(...)` でこれを読む。
--
-- 送る:   <C-s> (挿入・ノーマル)、ノーマルの <CR>、ZZ
-- 閉じる: ノーマルの q、ZQ、:q (書きかけは下書きとして残り、次に同じペインで開くと戻る)
-- 改行:   挿入モードの <CR> (普通の改行)

local env = vim.env
local session = env.REX_PROMPT_SESSION
local target = env.REX_PROMPT_TARGET
local self_block = env.REX_BLOCK
if not (session and target) then
  vim.notify("prompt box: REX_PROMPT_SESSION / REX_PROMPT_TARGET が無い", vim.log.levels.ERROR)
  return
end

local win_rows = tonumber(env.REX_PROMPT_WIN_ROWS) or 40
local rect = vim.split(env.REX_PROMPT_RECT or "0,1,1", ",")
local rect_x, rect_bottom, rect_w = tonumber(rect[1]), tonumber(rect[2]), tonumber(rect[3])
local MIN_ROWS = 2
local MAX_ROWS = math.max(MIN_ROWS, math.floor(win_rows * 0.4))

-- 下書きはペインごとに残す。
local draft_dir = vim.fn.stdpath("state") .. "/rex-prompt-box"
vim.fn.mkdir(draft_dir, "p")
local draft = draft_dir .. "/" .. target:gsub("[^%w%-]", "_") .. ".md"

---------------------------------------------------------------------------
-- 見た目: 入力欄だけを見せる
---------------------------------------------------------------------------
vim.cmd("silent! %bwipeout!")
vim.cmd.edit(vim.fn.fnameescape(draft))
local buf = vim.api.nvim_get_current_buf()
vim.bo[buf].bufhidden = "wipe"
vim.bo[buf].swapfile = false
vim.bo[buf].filetype = "markdown"

local function chrome()
  vim.o.laststatus = 0
  vim.o.showtabline = 0
  vim.o.cmdheight = 0
  vim.o.ruler = false
  vim.o.showmode = false
  vim.o.shortmess = vim.o.shortmess .. "IWsFc"
  vim.wo.number = false
  vim.wo.relativenumber = false
  vim.wo.signcolumn = "no"
  vim.wo.foldcolumn = "0"
  vim.wo.statuscolumn = ""
  vim.wo.winbar = ""
  vim.wo.cursorline = false
  vim.wo.list = false
  vim.wo.wrap = true
  vim.wo.linebreak = true
  vim.wo.breakindent = true
  vim.wo.scrolloff = 0
  -- incline.nvim (ファイル名の浮かぶ窓) は 2 行の欄では邪魔なので止める。
  if package.loaded["incline"] then
    pcall(function() require("incline").disable() end)
  end
end
chrome()
-- 普段の設定のプラグインは遅れて読み込まれる (VeryLazy) ので、少し後にも何度か。
for _, ms in ipairs({ 100, 400, 1000, 2500 }) do
  vim.defer_fn(chrome, ms)
end

---------------------------------------------------------------------------
-- rex の呼び出し
---------------------------------------------------------------------------
local function rex(args, stdin, on_exit)
  return vim.system(vim.list_extend({ "rex" }, args), { stdin = stdin, text = true }, on_exit)
end

local function api(method, payload)
  return rex({ "api", "call", "-s", session, method, "-" }, vim.json.encode(payload))
end

local layer_id
local function find_layer()
  if layer_id then return layer_id end
  local res = api("session.view", { session_id = session }):wait()
  if res.code ~= 0 then return nil end
  local ok, view = pcall(vim.json.decode, res.stdout)
  if not ok then return nil end
  for _, win in ipairs(view.windows or {}) do
    for _, layer in ipairs(win.layers or {}) do
      for _, b in ipairs(layer.blocks or {}) do
        if b.block_id == self_block then
          layer_id = layer.layer_id
          return layer_id
        end
      end
    end
  end
end

---------------------------------------------------------------------------
-- 高さを中身に合わせる (下端は対象のペインの下端に揃えたまま上に伸ばす)
---------------------------------------------------------------------------
-- 浮かぶレイヤーの枠などで、頼んだ行数と nvim が実際にもらう行数がずれる分。
local extra_rows = 0
local requested -- 最後に頼んだ行数 (枠の分を含む)

local function wanted_rows()
  local width = vim.api.nvim_win_get_width(0)
  local n = 0
  for _, line in ipairs(vim.api.nvim_buf_get_lines(buf, 0, -1, false)) do
    n = n + math.max(1, math.ceil(vim.fn.strdisplaywidth(line) / math.max(width, 1)))
  end
  return math.min(MAX_ROWS, math.max(MIN_ROWS, n))
end

local function resize()
  local rows = wanted_rows() + extra_rows
  if rows == requested then return end
  if not find_layer() then return end
  requested = rows
  local h = math.min(rows / win_rows, rect_bottom)
  api("session.resize_layer", {
    session_id = session,
    layer_id = layer_id,
    bounds = { rect_x, rect_bottom - h, rect_w, h },
  })
end

local group = vim.api.nvim_create_augroup("rex_prompt_box", { clear = true })
vim.api.nvim_create_autocmd({ "TextChanged", "TextChangedI" }, {
  group = group,
  buffer = buf,
  callback = function() resize() end,
})
vim.api.nvim_create_autocmd("VimResized", {
  group = group,
  callback = function()
    -- 頼んだ行数とずれていたら、そのずれを覚えて頼み直す。
    if requested then
      local got = vim.o.lines
      local base = requested - extra_rows
      if got ~= base then
        extra_rows = math.max(0, math.min(4, requested - got))
        requested = nil
        resize()
      end
    end
  end,
})

---------------------------------------------------------------------------
-- 送る・閉じる
---------------------------------------------------------------------------
local function save_draft()
  local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
  local text = table.concat(lines, "\n")
  if text:match("^%s*$") then
    os.remove(draft)
  else
    vim.fn.writefile(lines, draft)
  end
end

local closing = false
local function close()
  closing = true
  vim.cmd("qa!")
end

local function cancel()
  save_draft()
  close()
end

local function send()
  local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
  local text = table.concat(lines, "\n"):gsub("%s+$", "")
  if text == "" then
    os.remove(draft)
    return close()
  end
  -- 貼り付けとして送る (対象が bracketed paste を有効にしていれば、改行を含んでも一つの入力になる)。
  local res = api("block.event", {
    session_id = session,
    block_id = target,
    event = { type = "paste", payload = { text = text } },
  }):wait()
  if res.code ~= 0 then
    vim.notify("prompt box: 送れなかった: " .. (res.stderr or ""), vim.log.levels.ERROR)
    return
  end
  -- 貼り付けを読み終える前に Enter が届くと、改行として貼り付けの中に入ることがあるので少し待つ。
  vim.wait(150)
  rex({ "send-key", "-s", session, "-b", target, "enter" }):wait()
  os.remove(draft)
  close()
end

local map = function(modes, lhs, fn, desc)
  vim.keymap.set(modes, lhs, fn, { buffer = buf, nowait = true, desc = desc })
end
map({ "n", "i" }, "<C-s>", send, "入力欄: 送る")
map("n", "<CR>", send, "入力欄: 送る")
map("n", "ZZ", send, "入力欄: 送る")
map("n", "q", cancel, "入力欄: 送らずに閉じる (下書きは残る)")
map("n", "ZQ", cancel, "入力欄: 送らずに閉じる (下書きは残る)")

-- :q などで閉じたときも下書きを残す。
vim.api.nvim_create_autocmd("VimLeavePre", {
  group = group,
  callback = function()
    if not closing then save_draft() end
  end,
})

-- 下書きの末尾から書き始める。
vim.cmd("normal! G$")
vim.cmd("startinsert!")
vim.schedule(resize)
