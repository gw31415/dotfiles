---
name: "cloudflare-cf"
description: "Cloudflare の新CLI「cf」の使い方。DNS・D1・R2・KV・Workers の操作、cf cli search / cf schema / --dry-run、Wrangler からの cf migrate を扱うときに使う。"
---

# cf (Cloudflare CLI)

実行場所: oci (cf CLI と API トークンは OCI にある)。oci にいなければ `reach` スキルの表で入ってから実行する。

`cf` は Cloudflare の新しい公式CLI(2026-09-28 にオープンβとして発表。コマンドや設定は安定版までに変わりうる)。
Cloudflare の公開APIと Workers プロジェクトを1つのCLIで扱う。2,900 超のコマンドの大半は OpenAPI スキーマから生成される。
公式: https://developers.cloudflare.com/cf/ 。細部に迷ったら推測せずここを WebFetch で確認する。

**オンラインの会話では `host-cli-first-run` スキルに従い、dev-session-mcp 経由のホストで「存在確認をせず直接実行、失敗したときだけ導入」する。** 以下は cf 固有の内容だけ。

## 導入(cf 固有)

- 要件: Node.js 22.18 以降。Bun 上では `cloudflare.config.ts` を読むコマンドが失敗する。足りなければ導入方法(mise など)をユーザーに確認する。
- `npm install --global cf`。グローバル prefix が書き込み不可なら `npm install --global --prefix "$HOME/.local" cf` とし、`~/.local/bin` が `bash -lc` の PATH にあるか確認する。
- 同じCLIが `cf` と `cloudflare` の2名で入る。別の `cf`(Cloud Foundry CLI など)が PATH にあるなら `cloudflare` を使う。この衣突は「command not found」ではなく、異なるヘルプやエラーとして現れる。
- 更新: `npm install --global cf@latest`。確認: `cf --version`。
- テレメトリを切る: `cf cli telemetry disable` または環境変数 `DO_NOT_TRACK`(ユーザーが望むときだけ)。

## 認証

- オンラインの会話では API トークンを使う。`cf auth login` はブラウザ承認で、ブラウザの無いホストでは完了しにくい。
- 非対話・CI: 環境変数 `CLOUDFLARE_API_TOKEN`。これが最優先で、設定中は `cf auth create / activate / deactivate / delete` が動かない。
- **トークンをチャットに貼らせない、出力に出さない。** ユーザー本人がホストの環境ファイル(例 `~/.config/cf/env`、権限 600)に `CLOUDFLARE_API_TOKEN=...` を書き、実行時に `["bash","-lc","set -a; . ~/.config/cf/env; set +a; cf auth whoami"]` のように読み込む。トークンは必要なゾーン・リソースだけの最小権限で作るよう案内する。
- プロファイル: `cf auth create work` / `cf auth activate work`。複数アカウントなら、操作前に `cf auth whoami` で対象を確認する。

## コマンドの探し方

コマンド名を推測しない。

1. `cf cli search "タスクの説明"` — タスク全体を**1つの引用符付き引数**で渡す(無いと2語目以降が未知のコマンド扱いで失敗する)。一致するコマンドを最大5件、JSONで返す。
2. `cf schema <グループ> <操作>`(例 `cf schema d1 create`) — 生成APIコマンドの引数スキーマを見る。
3. `cf <コマンド> --help`。

## 安全な進め方

- 変更系(create / update / delete / deploy)は、まず `--dry-run` で送るリクエストを確認する。例: `cf d1 create --name my-database --dry-run`。
- **本番の変更・削除・デプロイは、実行前に内容をユーザーに示して了承を得る。** 削除は取り消せないことが多く、毎回確認する。
- 出力が大きいときは `cf zones list > zones.json` のようにファイルへ。
- `cf d1 query` のように、ローカルに相当する実装が無いコマンドはAPIを呼ばずエラーを返す。

## Workers プロジェクト

- 新規: `cf init <name>`(スクリプトからは `--package-manager npm` を付けて質問を避ける)。
- 設定は `cloudflare.config.ts`(型は `.cloudflare/types/index.d.ts` に生成)。
- `cf dev` / `cf build` / `cf deploy` は、プロジェクトに応じてフレームワーク自身のコマンド、Cloudflare Vite プラグイン、または Wrangler を実行する。
- `wrangler.jsonc` / `wrangler.toml` の既存プロジェクトは Wrangler のまま動く。`cf dev/build/deploy` を使う前に `cf migrate --dry-run` → `cf migrate` で変換し、生成された `cloudflare.config.ts` の `TODO(@cloudflare)` を解消する。機械的に決められない選択はユーザーに聞く。
- 資源系の `cf` コマンドは、Wrangler プロジェクトを変えずに併用できる。作業ディレクトリごとに `open_session` し、ファイルは `write_file`(64 KiB まで)で置く。

## 補足

- 環境変数ファイルは `.env` のみ読む。`cf deploy` などはビルド完了後に読む。
- シェル補完: `cf complete zsh >> ~/.zshrc`。