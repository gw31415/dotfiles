# dotfiles and configurations for ama

mise-first な dotfiles。開発ツール・ランタイム・シェル設定は mise が正で、
Nix は「はみ出る部分」の薄い wrapper のみに縮小している。

## 構成

共通設定と、マシンごとに選ぶ module (mise の config environment) に分けている。

| ファイル            | 読み込むマシン | 中身                                                                 |
| ------------------- | -------------- | -------------------------------------------------------------------- |
| `config.toml`       | 全マシン       | ランタイム・シェル・LSP・開発/日常 CLI、nvim/fish/git などの dotfiles |
| `config.macos.toml` | Mac            | brew / cask / mas、zsh・audiorouter 等   |
| `config.oci.toml`   | OCI サーバー   | OCI 専用の追加分と、サーバーを作り直す手順 (system service は手で戻す) |
| `oci/`              | OCI サーバー   | 手順が参照する unit・apt source 等の写し (秘密は含まない)             |
| `pi/`               | Mac・OCI から当てる | raspi-zerow (Raspberry Pi Zero W) の構成。pyinfra で `mise run pi:apply` (Pi に dotfiles は置かない) |
| `miserc.local.toml` | (git 管理外)   | そのマシンで読む module の選択                                        |
| `mise.lock` / `mise.<env>.lock` | —  | 各 config ファイルに対応する lockfile                                 |
| `flake.nix`, `nix/` | Mac (+任意で Linux) | nix-darwin の root 権限設定・フォント・Tailscale、Linux の任意共有層 |

| 層                 | OCI (Linux)                          | macOS                                  |
| ------------------ | ------------------------------------ | -------------------------------------- |
| ツール/言語        | mise (`config.toml`)                 | mise (`config.toml` + `config.macos.toml`) |
| dotfiles 配置      | `mise bootstrap` (`[dotfiles]`)      | 同左                                   |
| fish plugin        | pez (`config/fish/pez.toml` + lock)  | 同左                                   |
| ログインシェル     | fish (mise の aqua 版)               | fish (`/opt/homebrew/bin/fish`)          |
| GUI / host package | —                                    | `[bootstrap.packages]` (macOS module)   |
| 常駐サービス       | system service (`config.oci.toml` の手順) | `[bootstrap.macos.launchd.agents]`     |
| Nix                | 未使用 (任意: `.#shared`)            | root 権限設定・フォント・FUSE 系       |

conda backend の使用は `conda:poppler` / `conda:librsvg` の2点のみ
(prebuilt 配布が conda-forge にしか無いため)。

### どこに書くか

- 両方のマシンで使うもの → `config.toml`
- Mac でしか動かない・使わないもの (GUI、CoreAudio、Homebrew、zsh) → `config.macos.toml`
- OCI サーバーでだけ必要なもの → `config.oci.toml`
- arm64 Linux 向けの配布が無いだけのツールは `config.toml` に置き、
  `os = ["macos", "linux/x64"]` で絞る。

### Nix に残すもの

user-level のツール・dotfiles・シェルは mise と Homebrew に寄せ、Nix は
「Nix でないと宣言的に揃えにくいもの」だけに使う。

- root 権限が要る macOS 設定 (sudo の Touch ID、Spotlight の index 有効化)・
  フォント・Tailscale → nix-darwin
- user-level の macOS 設定 (defaults・LaunchAgent・ログインシェル) は Nix でなくても
  宣言的に書けるので mise (`config.macos.toml`) に置く
- gocryptfs / bindfs など mise・Homebrew に配布が無く、Linux の `.#shared` と
  同じ nixpkgs で揃えたいもの → nix-darwin の `systemPackages` と `.#shared`
- Nix 専用ツール (comma、nixfmt)

## 変更を確かめる

dotfiles 自身のテストは GitHub Actions で実行しない。変更した範囲を OCI で確認し、Mac 固有の動作は必要に応じて Mac 実機で確認する。
リポジトリのルートから `sh tests/check.sh automation`、`restore`、`relay`、`guard` の必要なものを実行する。
他のリポジトリ向けの失敗通知は、呼び出されたときだけ動く。

## Installation

### 新しい Mac

Apple Silicon の新規セットアップは [macOS の初期設定と復元](restore/macos.md) へ。共通の `mise bootstrap` をいきなり実行せず、プロファイル・Python・基本設定から順に進める。

クリーンインストールの場合は、先に [消去前の確認と復元リハーサル](restore/README.md) を済ませる。このリポジトリは設定を戻すためのもので、個人ファイル、辞書、鍵、アプリのデータは別に確保する。別環境で復元を確認するまでは、元の Mac を消去しない。

### OCI サーバー

[OCI の再構築手順](config.oci.toml) を参照。OCI で使う module は `oci`。設定を適用する前に `mise bootstrap --dry-run` で差分を確認する。OS 側のサービスと秘密情報の復元は別手順。

### Raspberry Pi

Pi 本体にこのリポジトリは置かない。Mac または OCI から [Pi の構成](pi/deploy.py) を適用する。コマンドと接続の前提は同ファイル冒頭を参照。

### module を外す・切り替える

`miserc.local.toml` から外しただけでは、その module が置いた symlink は残る。
外す前に `mise bootstrap unapply <module> --dry-run` で確認してから削除する。
module 由来の mise ツールは `mise prune` で消えるので、残したいものがあれば先に確認する。

### 旧 Home Manager 環境からの移行

mise は既存ファイルを上書きしない。まず `mise bootstrap --dry-run` で対象を
確認し、競合した destination が旧 `/nix/store` symlink であることを確認してから、
その symlink だけを手動で外して再実行する。通常ファイルや出所不明の symlink に
`--force-dotfiles` を使わないこと。

旧構成の `~/.config/mise -> <repo>/config/mise` は互換 symlink (`config/mise -> ..`)
により、そのままリポジトリ root を指す。既存 checkout を使い続ける場合は adopt し直さず、
`mise trust ~/.config/mise/config.toml` の後に `mise bootstrap` を実行する。
新しいマシンだけ `mise bootstrap --adopt` を使う。

### macOS (nix-darwin) の切替

```sh
sudo darwin-rebuild switch --flake ~/.config/mise
```

## mise Usage

```bash
mise bootstrap --dry-run          # 変更予定を確認
mise bootstrap                    # dotfiles・host package・tools を収束
mise bootstrap dotfiles apply     # dotfiles だけを収束
mise bootstrap packages status    # host package の状態確認 (Mac)
mise config ls                    # 読み込まれている config (module) を確認
mise run update                   # package / mise tool / pez の更新
```

## fish plugins (pez)

`config/fish/pez.toml` が一覧、`config/fish/pez-lock.toml` が固定版。
追加・更新は `pez` コマンドで行い、lock をコミットすること。
- `~/.config/fish/{functions,completions,conf.d}` は実ディレクトリのまま、
  repo ファイルを1件ずつ symlink する (pez が plugin をコピーする先のため)。

## 共有スキルとエージェント

[スキル目録](.claude-plugin/marketplace.json) が共有するスキルの一覧。ローカルの目録と配置は `mise run skills:check` で確認できる。

- [Claude Code / Codex で同じスキルを使う](restore/macos.md#共有スキル)
- [複数エージェントでの担当分けと引き継ぎ](restore/agents.md)
