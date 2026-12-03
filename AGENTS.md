# AGENTS.md

## 設定ファイルの置き場所

- `config.toml`: macOS と OCI の両方で使うもの。
- `config.macos.toml`: Mac でしか動かない・使わないもの (GUI、Homebrew/cask/mas、CoreAudio、zsh 等)。
- `config.oci.toml`: OCI サーバーでだけ必要なもの。サーバーの system service (dev-session-mcp、cloudflared、tunnel-client、sidestore-reflector 等) は `mise bootstrap` では入れず、`config.oci.toml` 冒頭の作り直し手順と `oci/` の写し (unit・apt source 等、秘密を含まないもの) で戻す。サーバーの設定を変えたら両方を合わせる。この repo は public なので、秘密の値と、非公開のソフトウェア (Rex 等のクローズドベータ) を β 未参加者が入手できる情報 (配布 URL・apt ソース・鍵・インストール手順) は置かない。設定 (defaults・設定ファイル・unit の drop-in) は置いてよい。
- arm64 Linux 向けの配布が無いだけのツールは `config.toml` に置き、`os = ["macos", "linux/x64"]` で絞る。
- module 内の項目には `os = "macos"` を付けない (module の選択で既に絞られている)。
- マシンごとの選択は git 管理外の `miserc.local.toml` (`env = ["macos"]` / `env = ["oci"]`)。コミットしない。
- lockfile は config ファイルごと: `config.toml` → `mise.lock`、`config.<env>.toml` → `mise.<env>.lock`。ツールを module 間で移したら lock の entry も移す。

## mise ツール追加時のバックエンド選定

対象: 上記いずれかの config ファイルにある `[tools]`。

優先順位:

1. デフォルトレジストリ (`mise registry` にあるもの。`node`・`go` 等の素名)
2. エコシステム系バックエンド (`npm:`・`go:`・`cargo:`・`gem:`・`pipx:`・`aqua:` 等)
   - `cargo:` は `cargo.binstall_only = true` のため binstall 提供が必須。提供なしは不可
   - `aqua:` はレジストリ登録があるもののみ (`mise ls-remote aqua:owner/repo` で確認)
3. `ubi:` は非推奨のため使わない。`github:` を使う
4. 最終手段: `github:` バックエンド。同一リリースに複数バイナリ同梱の場合は `tool_alias` + `matching` で分割する(例: emmylua_* + luafmt)

```toml
[tool_alias]
emmylua_ls = "github:EmmyLuaLs/emmylua-analyzer-rust"

[tools.emmylua_ls]
version = "latest"
matching = "emmylua_ls"
```

## mise config 編集時の注意

- `[tools.<name>]` 形式のテーブルは `[tools]` 内のフラットなエントリより後(`[env]` の直前等)に置く。途中挿入すると後続のフラットエントリがそのサブテーブルに吸収される
- 検証: `python3 -c "import tomllib; [tomllib.load(open(f,'rb')) for f in ('config.toml','config.macos.toml','config.oci.toml')]"`、`mise config ls` (読み込まれた module の確認)、`mise install` + `mise which <tool>`
- module ごとの差分確認: `mise -E macos bootstrap --dry-run` / `mise -E oci bootstrap --dry-run`

## kakehashi の設定ディレクトリは Neovim の runtimepath にも入っている

- `config/kakehashi/` (`~/.config/kakehashi`) は `config/nvim_lua/init.lua` で Neovim の `runtimepath` に足している。TOML の `lua_*` を Lua として injection する `queries/toml/injections.scm` を、kakehashi と Neovim の treesitter (ibl・rainbow-delimiters など) の両方で 1 つの file で共有するため。
- そのため `config/kakehashi/` に `queries/` 以外の runtime 用ディレクトリ (`lua/`・`plugin/`・`ftplugin/` など) や、別言語の `queries/` を足すと Neovim にも効く。足すときは Neovim 側と競合しないか確認し、競合するなら runtimepath に足すのをやめて Neovim 用に分ける。
- kakehashi 用に書いた query は Neovim で動くとは限らない。Neovim にも効く書き方 (`#lua-match?` を使う、行 offset を使わない等) を保ち、行末を越える `#offset!` は `config/nvim_lua/workarounds/offset_newline.lua` が補正している。
- 確認: TOML を開いて `ibl.scope.get` が `lua_*` の中で `if_statement` 等を返すこと。
