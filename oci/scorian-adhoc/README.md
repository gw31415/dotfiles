# scorian-adhoc

自作 iOS アプリ (Scorian ほか) の Ad Hoc 版を R2 バケット `scorian-adhoc` に置き、
登録済みの端末からインストールできるページ (index.html) を組み立てるスクリプト。

- 作業ディレクトリ: `~/.local/share/scorian-adhoc` (`SCORIAN_ADHOC_DIR` で変更可)。
  ipa・manifest・sections/・index.html と、URL の秘密のパス `token` を置く。
  token は repo に置かない。無くしたら `cf r2 objects list --bucket-name scorian-adhoc` で分かる。
- 使い方: ipa を作業ディレクトリに置いてから
  `~/.config/mise/oci/scorian-adhoc/publish.sh <コミット> <ビルド番号> [SHA-256]` (Scorian)、
  ほかのアプリは `publish-app.sh <アプリ名> <バンドルID> <コミット> <ビルド番号> [SHA-256]`。
