-- emmylua_ls 用プロジェクト設定 (Neovim からは kakehashi 経由で起動)。
-- Lua スクリプトとして評価され、os / table / string 等の標準ライブラリのみ利用可 (io なし)。
local vimruntime = os.getenv 'VIMRUNTIME'
local home = os.getenv 'HOME'
local cache_home = os.getenv 'XDG_CACHE_HOME'
if cache_home == nil or cache_home == '' then
	cache_home = home ~= nil and home ~= '' and home .. '/.cache' or nil
end
-- Neovim からは起動した世代を受け取る。単体の Lua では rsplug の入口が返す
-- メタデータを使い、配布版や読み込み制限のある環境では従来の opt を参照する。
local rsplug_library = os.getenv 'EMMYLUA_RSPLUG_LIBRARY'
local rsplug_opt = cache_home ~= nil and cache_home ~= '' and cache_home .. '/rsplug/pack/_gen/opt' or nil
if (not rsplug_library or rsplug_library == '') and home and home ~= '' and package and require and not vim then
	-- dofile では RSPLUG_GENERATION が反映されない。探索先もプロジェクト内に広げない。
	local previous = package.path
	package.path = home .. '/.cache/?.lua'
	local ok, generation = pcall(require, 'rsplug.init')
	package.path = previous
	if ok and type(generation) == 'table' and generation.dir then rsplug_opt = generation.dir end
end
-- cellwidths の templates/*.lua は UTF-8 でないデータファイルのため除外。
local rsplug_ignore = { '**/cellwidths/templates/*' }

local library = {}
-- vim.api 等の型は $VIMRUNTIME を実行時に解決して読み込む
-- (未設定環境では空リストで動くようガード)。
if vimruntime ~= nil and vimruntime ~= '' then library[#library + 1] = vimruntime end
if rsplug_library ~= nil and rsplug_library ~= '' then
	for dir in string.gmatch(rsplug_library, '[^:]+') do
		library[#library + 1] = { path = dir, ignoreGlobs = rsplug_ignore }
	end
elseif rsplug_opt ~= nil and rsplug_opt ~= '' then
	library[#library + 1] = { path = rsplug_opt, ignoreGlobs = rsplug_ignore }
end

return {
	['$schema'] = 'https://raw.githubusercontent.com/EmmyLuaLs/emmylua-analyzer-rust/refs/heads/main/crates/emmylua_code_analysis/resources/schema.json',
	-- Neovim 添付の Lua は LuaJIT。
	runtime = {
		version = 'LuaJIT'
	},
	diagnostics = {
		globals = { 'vim' }
	},
	workspace = {
		library = library
	}
}
