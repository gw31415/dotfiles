;; extends
;; rsplug の TOML 内 lua_* キー (lua_after / lua_before / lua_start / ...) の
;; 文字列値を Lua として Neovim の treesitter に解析させる。
;; indent-blankline のスコープ表示 (scope.injected_languages) が埋め込み Lua の
;; ブロックを辿れるようにするのが主目的 (無いと TOML の [[plugins]] 全体がスコープになる。
;; 解析そのものは config/nvim_rsplug/tweaks.toml の ibl 設定の SCOPE_ACTIVE フックで行う)。
;; kakehashi 用の config/kakehashi/queries/toml/injections.scm と対になるが、
;; Neovim 側は先頭改行を範囲に含めても困らないので三重引用は offset 3 だけで済ませる。
((pair
  (bare_key) @_key
  (string) @injection.content)
  (#lua-match? @_key "^lua_")
  (#lua-match? @injection.content "^'''")
  (#set! injection.language "lua")
  (#offset! @injection.content 0 3 0 -3))
((pair
  (bare_key) @_key
  (string) @injection.content)
  (#lua-match? @_key "^lua_")
  (#lua-match? @injection.content "^\"\"\"")
  (#set! injection.language "lua")
  (#offset! @injection.content 0 3 0 -3))
((pair
  (bare_key) @_key
  (string) @injection.content)
  (#lua-match? @_key "^lua_")
  (#lua-match? @injection.content "^'[^']")
  (#set! injection.language "lua")
  (#offset! @injection.content 0 1 0 -1))
((pair
  (bare_key) @_key
  (string) @injection.content)
  (#lua-match? @_key "^lua_")
  (#lua-match? @injection.content "^\"[^\"]")
  (#set! injection.language "lua")
  (#offset! @injection.content 0 1 0 -1))
