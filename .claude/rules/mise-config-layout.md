---
paths:
  - "config.toml"
  - "config.*.toml"
  - "mise*.lock"
  - "miserc*.toml"
  - "oci/**"
  - "pi/**"
  - "nix/**"
---

# 設定ファイルの置き場所

- `config.toml`: macOS と OCI の両方で使うもの。
- `config.macos.toml`: Mac でしか動かない・使わないもの (GUI、Homebrew/cask/mas、CoreAudio、zsh 等)。
- `config.oci.toml`: OCI サーバーでだけ必要なもの。サーバーの system service (sidestore-reflect、Rex のログインサーバー等) は `mise bootstrap` では入れず、`config.oci.toml` 冒頭の作り直し手順と `oci/` の写し (unit・apt source 等、秘密を含まないもの) で戻す。サーバーの設定を変えたら両方を合わせる。この repo は public なので、秘密の値と、非公開のソフトウェア (クローズドベータ等) を参加者以外が入手できる情報 (配布 URL・apt ソース・鍵・インストール手順) は置かない。公式に公開された入手方法 (Rex の install.sh・Homebrew cask 等) は出典の URL を添えて書いてよい。設定 (defaults・設定ファイル・unit の drop-in) は置いてよい。
- arm64 Linux 向けの配布が無いだけのツールは `config.toml` に置き、`os = ["macos", "linux/x64"]` で絞る。
- module 内の項目には `os = "macos"` を付けない (module の選択で既に絞られている)。
- マシンごとの選択は git 管理外の `miserc.local.toml` (`env = ["macos"]` / `env = ["oci"]`)。コミットしない。
- lockfile は config ファイルごと: `config.toml` → `mise.lock`、`config.<env>.toml` → `mise.<env>.lock`。ツールを module 間で移したら lock の entry も移す。
- マシン (Mac・OCI・Pi) に手を入れたら、同じ作業の中で dotfiles に宣言として書き戻し、main に push する。どこに書くか・当て方・確かめ方・入れないもの (秘密・Cloudflare 側の状態など) は `claude/plugins/dotfiles/skills/machine-config/SKILL.md`。
