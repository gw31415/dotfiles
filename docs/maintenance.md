# 運用ガイド

[セットアップ](../README.md) · [Mac の復元](../restore/macos.md) · [dotops](../automation/README.md)

## 設定の置き場所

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
(bootstrap の post-tools と `mise run update` で動く) が `~/.local/libexec/dotfiles/` に置き、バイナリか辞書が変わったら neoskkd を起こし直す (止まっていれば起こす)。
tailnet-relay は止まっているときだけ起こす (動いているものを起こし直すと claude.ai からの入り口が切れるため、新しい版は手で restart)。
`dotops` は `mise run automation:install` で同じ場所に置き直し、`rex-dopa-monitor` (Mac) と `home` (OCI) を起こし直す。

## 確かめる

GitHub Actions では回さない。変更した範囲を OCI で確かめ、Mac 固有の動作は Mac で確かめる。

リポジトリのルートで `sh tests/check.sh <対象>` を回す。

| 対象 | 中身 |
| --- | --- |
| `automation` | dotops の test・vet と、空のホームへの導入 (Linux) |
| `restore` | 一時 HOME での mise の動作、復元台帳とファイル目録 (`tests/restore.py`) |
| `relay` | tailnet-relay と Mac の Rex の呼び出し |
| `guard` | 自己改善の pre-push フック |
| `all` | 全部 |

## module を外す

`miserc.local.toml` から外しただけでは、その module が置いた symlink は残る。
先に `mise bootstrap unapply <module> --dry-run` で確かめてから外す。module のツールは `mise prune` で消える。

## mise の使い方

```bash
mise bootstrap --dry-run          # 変わるものを見る
mise bootstrap                    # dotfiles・パッケージ・ツール・常駐をそろえる
mise --no-hooks dot apply         # フックを実行せずに dotfiles を配置
mise bootstrap packages status    # ホストのパッケージ (Mac)
mise config ls                    # 読まれている config
mise run update                   # パッケージ・ツール・pez・dotops・常駐のサーバーを更新
```

## fish

- plugin は pez。`config/fish/pez.toml` が一覧、`config/fish/pez-lock.toml` が固定版。追加・更新は `pez` で行い、lock をコミットする。
- `~/.config/fish/{conf.d,functions,themes}` は実ディレクトリのまま、repo のファイルを 1 件ずつ symlink する (pez が plugin のファイルを置くため)。
  `~/.config/fish/completions` はディレクトリごと symlink し、ツールが書いた補完も repo に入れる。
- `mise activate fish` は PATH などで出力が変わるので、非対話シェル (`--shims`) でも毎回実行する。
  起動を軽くするため、fzf・pay-respects・pez の初期化の出力は `~/.cache/fish/init/` に置き、
  そのコマンドの実体 (パスか mtime) が変わったときだけ作り直す (`conf.d/08-cached-init.fish`)。
  ツールの設定を変えて出力が変わるときは `~/.cache/fish/init` を消す。
  Homebrew の mise が置く fish の自動 activate (`vendor_conf.d/mise-activate.fish`) は `MISE_FISH_AUTO_ACTIVATE=0` で止め、`conf.d/10-mise.fish` の 1 回だけにしている。

## 共有スキルとエージェント

[スキル目録](../.claude-plugin/marketplace.json) が共有するスキルの一覧。目録と配置のずれは `mise run skills:check` で見る。

- [Claude Code / Codex で同じスキルを使う](../restore/macos.md#共有スキル)
- [複数エージェントでの担当分けと引き継ぎ](../restore/agents.md)

## OCI の開発ツール

- Go は go.mod / go.work ごとに最低版を常設しない。共通の Go と標準の GOTOOLCHAIN=auto でビルドする。明示指定した mise の版、Node の engines、myemail CI の専用環境はそのまま使う。
- Git は gh を使う。Mac 用の GCM と専用 .NET SDK を OCI には入れない。Rust は最小プロファイルに rust-src、rustfmt、Clippy、rust-analyzer を足す。ローカル文書が必要なときは rustup component add rust-docs で取得できる。
- 毎時の disk-tidy で mise prune に加え、vhs、freeze、yt-dlp、litecli、asciinema は14日、ffmpeg 一式は30日間使わなければアンインストールする。導入直後、起動中、同一ツールに複数の版がある場合、再導入用リンクが欠けた場合は保留する。OCI の ext4 の relatime を前提に、実行ファイルのアクセス時刻と変更時刻を確認する。
- ~/.local/bin の同名コマンドが通常の作業ディレクトリを保って mise の設定から復元する。初回にはネットワークが必要。対象の確認は ~/.config/mise/oci/disk-tidy/tool.py --dry-run で行う。対象を増やすときは TOOLS と config.oci.toml のリンクを同時に変更し、全コマンドを確認する。
