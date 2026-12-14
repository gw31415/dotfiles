# dotfiles

[mise](https://mise.jdx.dev/) で管理する個人用の macOS・Linux 設定です。fish、Neovim、Git、開発ツールの設定を共有し、アプリや常駐サービスはマシンごとに切り替えます。

## クイックスタート

Apple Silicon の新しい Mac に Command Line Tools と [Homebrew](https://brew.sh/ja/) を用意し、空の `~/.config/mise` に設定を取得します。

```sh
brew install mise
mise -E macos bootstrap --adopt gw31415/dotfiles --only repos --save-env
mise bootstrap --dry-run
```

変更予定を確認したら、必要なものだけを適用できます。例えば `fd` とその除外設定を入れるには次を実行します。

```sh
mise install --locked fd
mise --no-hooks dot apply ~/.config/fd/ignore
mise exec fd -- fd --version
```

[Mac 全体のセットアップ](restore/macos.md#設定を適用する) では、Git のユーザー情報やログインシェルも変更します。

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
