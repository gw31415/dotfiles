---
paths:
  - "config/kakehashi/**"
  - "config/nvim_rsplug/tweaks.toml"
  - "config/nvim/lua/workarounds/offset_newline.lua"
---

# kakehashi の設定ディレクトリは Neovim の runtimepath にも入っている

- `config/kakehashi/` (`~/.config/kakehashi`) は `config/nvim_rsplug/tweaks.toml` の kakehashi のエントリ (`lua_start`) で Neovim の `runtimepath` に足している。TOML の `lua_*` を Lua として injection する `queries/toml/injections.scm` を、kakehashi と Neovim の treesitter (ibl・rainbow-delimiters など) の両方で 1 つの file で共有するため。
- そのため `config/kakehashi/` に `queries/` 以外の runtime 用ディレクトリ (`lua/`・`plugin/`・`ftplugin/` など) や、別言語の `queries/` を足すと Neovim にも効く。足すときは Neovim 側と競合しないか確認し、競合するなら runtimepath に足すのをやめて Neovim 用に分ける。
- kakehashi 用に書いた query は Neovim で動くとは限らない。Neovim にも効く書き方 (`#lua-match?` を使う、行 offset を使わない等) を保ち、行末を越える `#offset!` は `config/nvim/lua/workarounds/offset_newline.lua` が補正している。
- 確認: TOML を開いて `ibl.scope.get` が `lua_*` の中で `if_statement` 等を返すこと。
