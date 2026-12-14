# dotfiles

[mise](https://mise.jdx.dev/) で管理する個人用の macOS・Linux 設定です。fish、Neovim、Git、開発ツールの設定を共有し、アプリや常駐サービスはマシンごとに切り替えます。Mac のフォントとシステム設定は [nix-darwin](https://github.com/nix-darwin/nix-darwin) で管理します。

## クイックスタート

Apple Silicon の新しい Mac に Command Line Tools と [Homebrew](https://brew.sh/ja/) を用意し、空の `~/.config/mise` に設定を取得します。

```sh
brew install mise
mise -E macos bootstrap --adopt gw31415/dotfiles --only repos --save-env
```

Mac 全体を構築するときは、次の順に進めます。

1. [Nix と nix-darwin を導入する](restore/macos.md#nix-と-nix-darwin-を導入する)
2. [Tailscale を認証する](restore/macos.md#tailscale-を認証する)
3. [mise でアプリと開発環境をセットアップする](restore/macos.md#mise-で開発環境を構築する)

[一部の CLI や dotfiles だけを使う](restore/macos.md#一部のツールと設定だけを使う)場合は Nix を省けます。

- [Mac の消去前に確認すること](restore/README.md)
- [OCI サーバーのセットアップ](config.oci.toml)
- [Raspberry Pi のセットアップ](pi/deploy.py)

## リポジトリ構成

| 場所 | 内容 |
| --- | --- |
| [config.toml](config.toml) | 共通のツール、dotfiles、タスク |
| [config.macos.toml](config.macos.toml) / [config.oci.toml](config.oci.toml) | OS ごとのパッケージとサービス |
| [config/](config/) / [files/](files/) | アプリやシェルの設定ファイル |
| [automation/](automation/) | 常駐・定期処理を担う Go 製の `dotops` |
| [nix/](nix/) | nix-darwin で管理する Mac のシステム設定 |

更新、テスト、fish の設定は [運用ガイド](docs/maintenance.md) を参照してください。
