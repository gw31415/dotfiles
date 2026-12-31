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
- OCI の disk-tidy は毎時43分に mise prune を実行し、続けてグローバル設定の全ツールと各ツールの実行ファイルを mise から取得する。追加時の対象登録は不要。全コマンドの最終アクセス、変更、導入から14日（FFmpeg 一式は30日）経過したものを休眠させる。ext4 の relatime を前提とする。
- ログイン・導入基盤、systemd・定期処理、mise の depends、追跡中のプロジェクトの明示指定、シェル初期化、エディタ、実行スクリプトの処理系などの参照を検査する。動作中、版や名前の衝突、実行先や復元方法が不明な場合も残す。文字列から組み立てるコマンドなど、静的な調査で分からない依存は mise の depends で明示する。
- 休眠前に ~/.local/state/mise/oci-commands.json と ~/.local/bin の復元用リンクを用意する。通常のコマンド名で呼ぶと、初回だけネットワークから再取得し、mise の shim で引数と作業場所を保って実行する。mise ls --missing には休眠中も表示される。依存先になった場合は次回の整理時に復元する。設定から外した場合は専用リンクのみ片付ける。
- 判定は ~/.config/mise/oci/disk-tidy/tool.py --report、変更候補だけなら --dry-run。テストは /usr/bin/python3 -B oci/disk-tidy/test_tool.py で実行する。
- --report は導入済みの版ごとにディスク使用量（MiB）と保護理由を表示する。共有ファイルや rustup など別管理の領域があるため、解放量は df で確認する。
- systemd・cron のコマンド、起動用シェル、fish の初期化、Git の実行設定を検査する。説明文・引数だけの一致や言語別の LSP は常駐扱いにしない。間接起動する基盤は tool.py の BASE に根拠とともに記載する。同名コマンドは保護済みの別ツールに shim が解決される場合のみ、その別ツールに任せる。
