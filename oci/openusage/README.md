# OpenUsage 読み取り用 Linux 移植

[robinebers/openusage](https://github.com/robinebers/openusage/tree/ecfa390c2516de48ea05a91e9c5ea364be620861/Sources/OpenUsage/Providers/ZAI)
の ZAIUsageMapper、ZAIResetsMapper の残量と有効期限の変換を Node.js に移植。MIT、LICENSE.OpenUsage 参照。
上流の GUI と CLI は macOS 用。OCI は Linux ARM64 で、Codex 側は CodexBar CLI 0.87.0 の JSON を使う。
リセチケの消費・購入・ルーティング機能は持たない。

- OCI で codex login 済み、GLM の既存の ~/.config/glm-hub/secrets.json が必要。初回は gh で固定版を取得し SHA256 照合。
- config.oci.toml の openusage-timer が毎時 02、17、32、47 分に run を実行。手動確認は oci/openusage/run と node --test oci/openusage/usage.test.mjs。
- ~/.local/state/openusage/snapshot.json (0600) を原子的に更新。取得失敗は null、時刻は UTC。集計から30分経過後は stale。期限と残量は asOf 時点。
- mcp.amas.dev の tailnet-relay_openusage({}) から取得。Cloudflare Access 認証側だけに登録し、リクエストで外部通信を起動しない。
- ChatGPT と Codex は一契約。Codex の費用は OCI のローカル履歴にある直近7日分の API 定価換算で、実請求や全端末の消費とは異なる。OpenAI の券は枚数と最短期限。Z.ai の利用はアカウント全体の直近7日。契約行の通貨・請求状態が不明なときは合算しない。TIME_LIMIT は月間の回数枠。
- Event Hub の履歴や依頼内容を読まない。契約指標とタスク種別の実績は独立したまま扱う。
