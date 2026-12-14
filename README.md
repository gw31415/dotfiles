# dotfiles and configurations for ama

mise-first な dotfiles。ツール・ランタイム・dotfiles の配置・常駐は mise が正で、Nix は Mac の root 権限が要る設定だけに使う。
常駐や定期の処理は Go のシングルバイナリ `dotops` (`automation/`) にまとめている。

## 構成

| 場所 | 読むマシン | 中身 |
| --- | --- | --- |
| `config.toml` | 全マシン | ランタイム・LSP・CLI、nvim・fish・git などの dotfiles、共通の task とフック |
| `config.macos.toml` | Mac | brew・cask・mas、defaults、launchd の LaunchAgent、zsh・audiorouter など |
| `config.oci.toml` | OCI サーバー | OCI だけのツール、systemd の user unit、サーバーを作り直す手順 (冒頭のコメント) |
| `miserc.local.toml` | (git 管理外) | そのマシンで読む module (`env = ["macos"]` か `env = ["oci"]`) |
| `mise.lock`・`mise.<env>.lock`・`locks/` | — | config ごとの lockfile と、npm・pipx の依存の固定 |
| `automation/` | Mac・OCI | `dotops` の Go ソース ([automation/README.md](automation/README.md)) |
| `config/` | 全マシン | 各ツールの設定。`goda-skk`(neoskkd)・`tailnet-relay` など自前の Go のサーバーもここ |
| `claude/` | 全マシン | Claude Code のプラグイン (スキル) と自己改善の pre-push フック |
| `oci/` | OCI | 手順が参照する unit・apt source などの写し (秘密は含まない) |
| `pi/` | Mac・OCI から当てる | raspi-zerow の構成。pyinfra で `mise run pi:apply` (Pi に dotfiles は置かない) |
| `restore/` | Mac | 消去前の確認とクリーンインストールからの復元 |
| `flake.nix`・`nix/` | Mac | nix-darwin (sudo の Touch ID、Spotlight、フォント、Tailscale、gocryptfs など) |
| `tests/` | — | `sh tests/check.sh <対象>` で手元で回す検査 |

| 層 | OCI (Linux) | Mac |
| --- | --- | --- |
| ツール・言語 | mise (`config.toml` + `config.oci.toml`) | mise (`config.toml` + `config.macos.toml`) |
| dotfiles の配置 | `mise bootstrap` (`[dotfiles]`) | 同左 |
| fish の plugin | pez (`config/fish/pez.toml` + lock) | 同左 |
| ログインシェル | fish (mise の aqua 版) | fish (Homebrew) |
| GUI・ホストのパッケージ | — | `[bootstrap.packages]` |
| 常駐・定期 | `[bootstrap.linux.systemd.units]` (user unit) | `[bootstrap.macos.launchd.agents]` |
| system service・秘密 | `config.oci.toml` 冒頭の手順で手で戻す | nix-darwin |

### どこに書くか

- 両方で使うもの → `config.toml`。arm64 Linux 向けの配布が無いだけなら `os = ["macos", "linux/x64"]` で絞る。
- Mac でしか動かない・使わないもの → `config.macos.toml`。OCI だけのもの → `config.oci.toml`。
- ツールを module 間で移したら lockfile の entry も移す。
- マシンに手で入れた変更は、同じ作業で dotfiles に書き戻して main に push する。
- 常駐・定期の処理は `dotops` のサブコマンドにし、unit からは `~/.local/libexec/dotfiles/dotops <コマンド>` を直接呼ぶ。
  シェルや Python のスクリプトを新しく常駐させない。

## 常駐と定期

| 名前 | マシン | 中身 |
| --- | --- | --- |
| `home` | OCI | 在宅判定 (OwnTracks・Pi の Wi-Fi) と、それに合わせたエアコン・照明のルール。`dotops home` |
| `disk-tidy` | OCI | 1 時間ごと。一時ファイルと mise の古い版を消し、90% 以上ならキャッシュも消して GitHub に issue。`dotops disk-tidy` |
| `rex-reap` | Mac・OCI | Rex の終わったセッションを回収。`dotops rex-reap` |
| `rex-dopa-monitor` | Mac | Claude の作業中はスリープさせない。`dotops awake-monitor` |
| `neoskkd` | Mac・OCI | SKK サーバー (myhugejisyo)。`mise run services:build` で作ったものを起動 |
| `tailnet-relay` | OCI | MCP ポータルから tailnet の各マシンへの橋渡し (同上) |
| `rsplug-watch` | Mac・OCI | rsplug の設定の変更を見張って再生成 |

自前の Go のサーバーは起動のたびにビルドしない。`mise run services:build`
(bootstrap の post-tools と `mise run update` で動く) が `~/.local/libexec/dotfiles/` に置き、neoskkd を起こし直す。
tailnet-relay は止まっているときだけ起こす (動いているものを起こし直すと claude.ai からの入り口が切れるため、新しい版は手で restart)。
`dotops` は `mise run automation:install` で同じ場所に置き直し、`rex-dopa-monitor` (Mac) と `home` (OCI) を起こし直す。

## 確かめる

GitHub Actions では回さない。変更した範囲を OCI で確かめ、Mac 固有の動作は Mac で確かめる。

リポジトリのルートで `sh tests/check.sh <対象>` を回す。

| 対象 | 中身 |
| --- | --- |
| `automation` | dotops の test・vet と、空のホームへの導入 (Linux) |
| `restore` | bootstrap と restore/ の Python (`tests/bootstrap.py`) |
| `relay` | tailnet-relay と Mac の Rex の呼び出し |
| `guard` | 自己改善の pre-push フック |
| `all` | 全部 |

## Installation

### 新しい Mac

Apple Silicon の新規セットアップは [macOS の初期設定と復元](restore/macos.md) へ。共通の `mise bootstrap` をいきなり実行せず、プロファイル・Python・基本設定から順に進める。

クリーンインストールの場合は、先に [消去前の確認と復元リハーサル](restore/README.md) を済ませる。このリポジトリは設定を戻すためのもので、個人ファイル、辞書、鍵、アプリのデータは別に確保する。別環境で復元を確認するまでは、元の Mac を消去しない。

root 権限が要る設定は nix-darwin で当てる (sudo のパスワードが要る)。

```sh
sudo darwin-rebuild switch --flake ~/.config/mise
```

### OCI サーバー

[OCI の作り直し手順](config.oci.toml) (冒頭のコメント) を参照。module は `oci`。当てる前に `mise bootstrap --dry-run` で差分を見る。system service と秘密の復元は別の手順。

### Raspberry Pi

Pi 本体にこのリポジトリは置かない。Mac か OCI から [Pi の構成](pi/deploy.py) を当てる。コマンドと接続の前提は同ファイル冒頭。

### module を外す

`miserc.local.toml` から外しただけでは、その module が置いた symlink は残る。
先に `mise bootstrap unapply <module> --dry-run` で確かめてから外す。module のツールは `mise prune` で消える。

## mise の使い方

```bash
mise bootstrap --dry-run          # 変わるものを見る
mise bootstrap                    # dotfiles・パッケージ・ツール・常駐をそろえる
mise bootstrap dotfiles apply     # dotfiles だけ
mise bootstrap packages status    # ホストのパッケージ (Mac)
mise config ls                    # 読まれている config
mise run update                   # パッケージ・ツール・pez・dotops・常駐のサーバーを更新
```

## fish

- plugin は pez。`config/fish/pez.toml` が一覧、`config/fish/pez-lock.toml` が固定版。追加・更新は `pez` で行い、lock をコミットする。
- `~/.config/fish/{conf.d,functions,themes}` は実ディレクトリのまま、repo のファイルを 1 件ずつ symlink する (pez が plugin のファイルを置くため)。
  `~/.config/fish/completions` はディレクトリごと symlink し、ツールが書いた補完も repo に入れる。
- 起動を軽くするため、`mise activate`・fzf・pay-respects などの初期化の出力は `~/.cache/fish/init/` に置き、
  そのコマンドの実体 (パスか mtime) が変わったときだけ作り直す (`conf.d/08-cached-init.fish`)。
  ツールの設定を変えて出力が変わるときは `~/.cache/fish/init` を消す。
  Homebrew の mise が置く fish の自動 activate (`vendor_conf.d/mise-activate.fish`) は `MISE_FISH_AUTO_ACTIVATE=0` で止め、`conf.d/10-mise.fish` の 1 回だけにしている。

## 共有スキルとエージェント

[スキル目録](.claude-plugin/marketplace.json) が共有するスキルの一覧。目録と配置のずれは `mise run skills:check` で見る。

- [Claude Code / Codex で同じスキルを使う](restore/macos.md#共有スキル)
- [複数エージェントでの担当分けと引き継ぎ](restore/agents.md)
