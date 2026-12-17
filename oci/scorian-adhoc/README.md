# scorian-adhoc

自作 iOS アプリ (Scorian ほか) の Ad Hoc 版を R2 バケット `scorian-adhoc` に置き、
登録済みの端末からインストールできるページ (index.html) を組み立てるスクリプト。

- 作業ディレクトリ: `~/.local/share/scorian-adhoc` (`SCORIAN_ADHOC_DIR` で変更可)。
  ipa・manifest・sections/・index.html と、URL の秘密のパス `token` を置く。
  token は repo に置かない。無くしたら `cf r2 objects list --bucket-name scorian-adhoc` で分かる。
- 使い方: ipa を作業ディレクトリに置いてから
  `~/.config/mise/oci/scorian-adhoc/publish.sh <コミット> <ビルド番号> [SHA-256]` (Scorian)、
  ほかのアプリは `publish-app.sh <アプリ名> <バンドルID> <コミット> <ビルド番号> [SHA-256]`。

配布処理は共有ページの更新を含めて直列に実行する。公開したページ、manifest、
IPA が手元とバイト単位で一致したら、同じアプリの過去の IPA とビルド番号付き
manifest を R2 から削除する。ビルド番号は数字を使う。検証に失敗した場合は
旧版を残すので、原因を解消して再実行する。削除対象のテストは
`bash test-publish.sh` で実行できる（R2 への通信なし）。
