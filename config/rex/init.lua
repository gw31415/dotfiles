-- Rex の設定 (~/.config/rex/init.lua)。キーの割り当てとアクションを置く。
-- 書き換えたら `rex config check` で読めるか確かめ、`rex config reload` で当てる。

---------------------------------------------------------------------------
-- 入力欄 (prompt box)
--
-- Claude Code などの TUI の入力欄は狭く、Ctrl-G の $EDITOR は会話を隠してしまう。
-- そこで、対象のペインの下端に Neovim の小さな浮かぶレイヤーを重ね、書いた文を
-- 貼り付け (bracketed paste) で対象に送ってから Enter を押す。
-- Neovim 側の動き (送信・閉じる・高さの追従) は prompt-box.lua にある。
---------------------------------------------------------------------------

local prompt_box = {}

-- Ctrl-G で入力欄を開く対象。これ以外のプログラムでは Ctrl-G をそのまま通す。
prompt_box.agents = {
  claude = true,
  codex = true,
  opencode = true,
  gemini = true,
  crush = true,
  aider = true,
  amp = true,
  copilot = true,
  ["cursor-agent"] = true,
}

prompt_box.min_rows = 2

local function basename(path)
  if type(path) ~= "string" then return nil end
  return path:match("([^/]+)$")
end

-- ブロックを呼ぶ。失敗したら nil を返す。
local function block_method(session_id, block_id, method, args)
  local res = rex.call("block.method", {
    session_id = session_id,
    block_id = block_id,
    method = method,
    args = args or {},
  })
  return res
end

-- 前面で動いているプログラムの名前 (claude など)。node のスクリプトなら argv から取る。
local function foreground_name(session_id, block_id)
  local proc = block_method(session_id, block_id, "process")
  local fg = proc and proc.foreground
  if not fg then return nil end
  local names = { fg.name, basename(fg.invoked_path), basename(fg.path), basename(fg.argv0) }
  for _, n in ipairs(names) do
    if n and prompt_box.agents[n] then return n, fg end
  end
  return names[1], fg
end

-- session.view の中から block_id を持つ layout の節を探し、窓とレイヤーと一緒に返す。
local function find_block(view, block_id)
  local function walk(node)
    if type(node) ~= "table" then return nil end
    if node.block_id == block_id and node.rect then return node end
    for _, v in pairs(node) do
      if type(v) == "table" then
        local found = walk(v)
        if found then return found end
      end
    end
    return nil
  end
  for _, win in ipairs(view.windows or {}) do
    for _, layer in ipairs(win.layers or {}) do
      local node = walk(layer.layout)
      if node then return node, win, layer end
    end
  end
  return nil
end

local function clamp(v, lo, hi)
  if v < lo then return lo end
  if v > hi then return hi end
  return v
end

function prompt_box.open(ctx)
  local session_id = ctx.session_id
  local target = ctx.block_id
  if not session_id or not target then
    rex.log("prompt box: 対象のペインが分からない")
    return false
  end

  local view = rex.call("session.view", { session_id = session_id })
  local node, win, layer = find_block(view, target)
  if not node then
    rex.log("prompt box: ペインが窓の中に見つからない: " .. target)
    return false
  end
  if layer.kind ~= "tiled" then
    -- 浮かぶレイヤーの中 (入力欄そのものを含む) からは開かない。
    return false
  end

  local size = block_method(session_id, target, "size") or {}
  local rect = node.rect -- [x, y, w, h] (窓に対する割合)
  local rows = size.rows or 24
  local columns = size.columns or 80
  -- ペインの行数と高さの割合から、窓全体の行数を見積もる。
  local win_rows = rows / rect[4]
  local box_rows = prompt_box.min_rows
  local h = clamp(box_rows / win_rows, 0.01, rect[4])
  local bottom = rect[2] + rect[4]

  local _, fg = foreground_name(session_id, target)
  local cwd = fg and fg.cwd or nil

  local script = os.getenv("HOME") .. "/.config/rex/prompt-box.lua"
  local res = rex.call("session.new_layer", {
    session_id = session_id,
    window_id = win.window_id,
    bounds = { rect[1], bottom - h, rect[3], h },
    focus = true,
    layout = {
      block = {
        flavor = "com.superlogical.terminal.shell",
        label = "prompt",
        options = {
          command = { "nvim", "+lua dofile(vim.env.REX_PROMPT_SCRIPT)" },
          cwd = cwd,
          size = { columns = columns, rows = box_rows },
          env = {
            REX_PROMPT_SCRIPT = script,
            REX_PROMPT_SESSION = session_id,
            REX_PROMPT_TARGET = target,
            REX_PROMPT_WIN_ROWS = string.format("%.3f", win_rows),
            REX_PROMPT_RECT = string.format("%.6f,%.6f,%.6f", rect[1], bottom, rect[3]),
          },
        },
      },
    },
  })
  if not res or not res.layer_id then
    rex.log("prompt box: レイヤーを作れなかった")
    return false
  end
  return true
end

rex.action {
  name = "prompt_box",
  title = "Prompt Box",
  description = "フォーカスしているペインの下端に Neovim の入力欄を開き、書いた文をそのペインに送る",
  keywords = "prompt input nvim neovim claude 入力欄",
  run = function(ctx)
    prompt_box.open(ctx)
  end,
}

-- Ctrl-G: エージェントの CLI の上では入力欄を開き、それ以外ではそのまま通す。
rex.bind("ctrl+g", function(ctx, ev)
  if not ctx.session_id or not ctx.block_id then return false end
  local name = foreground_name(ctx.session_id, ctx.block_id)
  if not (name and prompt_box.agents[name]) then return false end
  return prompt_box.open(ctx)
end)
