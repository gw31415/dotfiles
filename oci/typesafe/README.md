# OCI の判断サービス

初回はこのディレクトリで npm ci --ignore-scripts。TypeSafe のキーは ~/.config/typesafe/api-key（0600）だけに置く。mise bootstrap linux systemd-units apply で受け手を起動。既存の Amas MCP 認証を利用する。鍵なしでは受注しない。

Event Hub の capability は typed-decision。body は次の形式の JSON 文字列。外部送信を許可した匿名テキストだけを渡す。タイトルは送信しない。summary に質問名と判定値を返す。判定は権限付与や承認に使わない。

    {"allowTypeSafe":true,"state":"配送はいつですか","questions":{"shipping":{"type":"noul","instructions":"配送についての質問"}}}

同じ入力を Cloudflare Access 側の typesafe_decide に渡すと詳細な answers を返す。choice、score、noul に対応。OpenUsage の typesafe 行はこの連携で計量できた応答に限り、直近7日の入力と公開単価の概算を示す。契約全体の残高や請求を表さない。

skills_resolve には state と任意の required（スキル名配列）、allowTypeSafe を渡す。機密情報を含む場合は外部送信を無効にする。候補と適用本文を確認し、足りない場合は skills_list と skills_read で補う。本文は dotfiles の HEAD のみを使う。外部リポジトリは対象外。未対応の拡張子は配信しない。
node --test decision.test.mjs はオフライン、node eval.mjs は合成データで実 API を呼ぶ。
