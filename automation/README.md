# ホスト自動化

Linux と macOS の常駐・定期ジョブは、ホストごとにビルドした
`~/.local/libexec/dotfiles/dotops` を OS から直接起動する。公開 CLI や旧 `dot` の代替ではない。
起動間隔・実行ユーザー・認証情報・OS のサービス境界は変更しない。

| 実装 | 呼び出し元 |
| --- | --- |
| `awake`・`rexreap` | macOS のスリープ抑止、macOS/OCI の Rex 回収 |
| `jobfailure`・`hooksetup` | OCI の失敗取り込み、Claude の通知・設定 |
| `agentworktree`・`agentledger`・`rexobserve` | 隔離・状態照合・台帳。台帳は Linux の既存パイロットだけ |
| `continuation`・`researchdispatch`・`skillcatalog` | 完了条件・続行条件と着手時の検査、スキル一覧 |
| `adhocindex` | 配布ページのローカル生成だけ。署名・配置先や公開方法は既存のまま |

## 導入と復元

- 空の端末は最初の POSIX ブートストラップをそのまま使う。通常の mise bootstrap は
  post-dotfiles でロックされた Go を導入し、defaults・launchd・systemd より前に dotops を置く。
  dotfiles の部分適用を選ぶ場合もこのフックは走る。ファイルだけ適用するには既存の `mise dot apply` を使う。
- 起動設定だけを部分適用するときは、最初に `mise install --locked go` と
  `mise run automation:install`。この task はビルドと配置だけで、サービスや設定には触れない。
  Mac の実行ファイルは Developer ID Application 署名を必須とする。
  複数の署名 ID がある場合は `DOTOPS_CODESIGN_IDENTITY` で選ぶ。dopa 本体やヘルパーの証明書・許可は変更しない。
  新規 Mac で証明書が未復元の場合は [復元ガイド](../restore/macos.md) の base と個別の CLI 手順を先に進め、
  全体 bootstrap と監視の起動は証明書の復元後に行う。
- 稼働端末では同じリビジョンのバイナリを先に配置して起動確認する。Rex の作業が終了してから
  関連の unit だけを切り替える。Mac の旧監視は新監視と同じ確認ファイルを使うため、同時に起動しない。
  台帳の既存 DB を試験に流用せず、移行時は旧サーバを停止してから同じ状態を引き継ぐ。
- 戻す場合は旧設定と旧実装へ unit 単位で戻す。Claude の hook は旧スクリプトが配置されていることを確認し、
  旧リビジョンからスクリプトを復元した後、Go バイナリを外す前に Mac で `~/.local/libexec/dotfiles/dotops awake-hook --rollback`、
  対象の Mac または OCI で `~/.local/libexec/dotfiles/dotops job-failure-hook --rollback` を実行する。
  それぞれ登録した完全一致のグループだけを従来のコマンドに戻す。
  旧実装は現在のツリーに置かず、Git の履歴から復元する。

## 検証

`cd automation && go test -mod=readonly ./... && go vet -mod=readonly ./...`。
リポジトリのルートから `sh tests/dotops_install.sh` で空のホームへの導入と正しいリビジョンのスキル一覧を確認できる。
GitHub Actions は使わず、変更した範囲に応じて `sh tests/check.sh automation`、`restore`、`relay`、`guard` を手元で実行する。Mac 固有の変更は必要に応じて Mac 上で検証し、型やテストの確認と launchd / dopa の実動作を区別する。
