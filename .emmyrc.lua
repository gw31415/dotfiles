-- emmylua_ls 用プロジェクト設定 (Neovim からは kakehashi 経由で起動)。
-- Lua スクリプトとして評価され、os / table / string 等の標準ライブラリのみ利用可 (io なし)。
local library = {}
local vimruntime = os.getenv 'VIMRUNTIME'
if vimruntime and vimruntime ~= '' then library[#library + 1] = vimruntime end

-- rsplug の初回生成前も Neovim の型は使えるようにする。
-- 探索はキャッシュに限定し、作業ディレクトリの同名モジュールは読まない。
local home = os.getenv 'HOME'
if not vim and home and home ~= '' then
	local previous, native = package.path, package.cpath
	package.path, package.cpath = home .. '/.cache/?.lua', ''
	local ok, generation = pcall(require, 'rsplug.init')
	package.path, package.cpath = previous, native
	if ok and type(generation) == 'table' and generation.dir then
		library[#library + 1] = {
			path = generation.dir,
			-- cellwidths のテンプレートは UTF-8 でないデータ。
			ignoreGlobs = { '**/cellwidths/templates/*' }
		}
	end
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
