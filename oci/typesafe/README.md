# OCI の判断サービス

初回はこのディレクトリで npm ci --ignore-scripts。TypeSafe のキーは ~/.config/typesafe/api-key（0600）だけに置く。mise bootstrap linux systemd-units apply で受け手を起動。既存の Amas MCP 認証を利用する。鍵なしでは受注しない。

Event Hub の capability は typed-decision。body は次の形式の JSON 文字列。外部送信を許可した匿名テキストだけを渡す。タイトルは送信しない。summary に質問名と判定値を返す。判定は権限付与や承認に使わない。

    {"allowTypeSafe":true,"state":"配送はいつですか","questions":{"shipping":{"type":"noul","instructions":"配送についての質問"}}}

同じ入力を Cloudflare Access 側の typesafe_decide に渡すと詳細な answers を返す。choice、score、noul に対応。OpenUsage の typesafe 行はこの連携で計量できた応答に限り、直近7日の入力と公開単価の概算を示す。契約全体の残高や請求を表さない。

skills_resolve には state と任意の required（スキル名配列）、allowTypeSafe を渡す。機密情報を含む場合は外部送信を無効にする。候補と適用本文を確認し、足りない場合は skills_list と skills_read で補う。本文は dotfiles の HEAD のみを使う。外部リポジトリは対象外。未対応の拡張子は配信しない。
node --test decision.test.mjs はオフライン、node eval.mjs は合成データで実 API を呼ぶ。

skills_list、skills_resolve、skills_read、skills_read_resource の revision が異なる場合は一覧から取り直す。
mode が jev の時だけ判定成功。local (外部判定なし) と fallback (判定失敗) では必須項目と一覧から補う。
候補や一致は実行の許可ではない。無人進行は依頼本文の明示と現在の権限を確認する。
過負荷で対話の期限内に再試行できない場合は retryAfterMs を返す。実 API 評価はこの待ち時間を尊重する。

## 選択精度と取得の監査

node --test *.test.mjs は外部通信を行わない。audit-cases.json は匿名の合成例で、各行は入力、期待集合、最小の必須名、従来の必須名。採点前に固定する。
外部判定を許可した評価のみ node audit-collect.mjs > /tmp/scores.jsonl を使い、同じ版で node audit-score.mjs /tmp/scores.jsonl を実行する。作業ツリーは clean で実行する。
HOLDOUT=1 は追加10例、HOLDOUT=2 は語句一致に頼りにくい8例。収集・採点に同じ値を指定する。追加セットに必須指定はない。
各例で外部判定を1回取得し、同じスコアを再生して必須名だけを変える。raw は Jev の閾値以上、none/min/current はローカル規則との和に段階制約を適用。local は外部判定なし。
recall/precision はラベルのマイクロ平均、over は余計な選択が一つ以上ある例の割合。negativeHit は期待集合が空の例での誤選択数。
失敗は外部判定の成功に含めない。DETAIL=1 で過不足を列挙。個別のモデル判断は変動する。期待集合には作業方針上の判断を含む。

audit.mjs の verifySkill は一覧と全応答の同一性、連続バイト範囲、合計サイズと SHA-256 を検査する。inventory の初期値は未読・未適用。
取得の成功で適用を代用しない。段階ごとに根拠と資料要否を記録し、計画後にスキルを再選定する。
