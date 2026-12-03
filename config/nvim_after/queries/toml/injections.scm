;; extends
;; rsplug の TOML 内 lua_* キー (lua_after / lua_before / lua_start / ...) の
;; 文字列値を Lua として Neovim の treesitter に解析させる。
;; treesitter を読む機能 (indent-blankline のスコープ表示 (scope.injected_languages)、
;; rainbow-delimiters、textobject など) が埋め込み Lua のブロックを辿れるようにする。
;; kakehashi が付いたバッファでは組み込みハイライタが止まるので、構文木 (injection 込み) の
;; 更新は config/nvim_after/lsp/kakehashi.lua の decoration provider が担う。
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
