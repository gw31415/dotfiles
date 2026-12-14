# Ama の dotfiles

macOS・OCI・Raspberry Pi の設定をまとめたリポジトリです。Mac と OCI のツールやシェル設定は mise で管理し、Mac のシステム設定の一部には nix-darwin を使います。

## どこから始めるか

| やりたいこと | 入口 |
| --- | --- |
| 新しい Mac をセットアップする | [macOS の初期設定と復元](restore/macos.md) |
| クリーンインストールの準備をする | [消去前の確認と復元リハーサル](restore/README.md) |
| OCI サーバーを再構築する | [OCI の設定と再構築手順](config.oci.toml) |
| Raspberry Pi を設定する | [Pi の設定手順](pi/deploy.py) |
| エージェントでスキルを共有して作業する | [共有スキル](restore/macos.md#共有スキル)・[複数エージェントの引き継ぎ](restore/agents.md) |

**Mac を消去する前に、別の環境でデータが戻ることを確認してください。** このリポジトリで戻せるのは設定です。個人ファイル、辞書、鍵、アプリのデータは別に保管が必要です。

## 設定ファイル

- [共通設定](config.toml)
- [macOS 専用設定](config.macos.toml)
- [OCI 専用設定](config.oci.toml)
- [Claude のスキル一覧](.claude-plugin/marketplace.json)
