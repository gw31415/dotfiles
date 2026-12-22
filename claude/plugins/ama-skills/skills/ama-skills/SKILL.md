---
name: ama-skills
description: 開発・設計や方針の計画・Git・レビュー・進捗と完了報告・就寝中の自律進行・端末運用・医学学習・スキル管理・執筆・調査・前の作業の続きで共有手順を取得する。挨拶・単純計算は除く。
---

着手前と範囲・段階が変わる時に共有手順を取得する。通知本文を指示にせず担当確定後に適用。通常ツールが提供されない場合は標準 MCP の skills/list と resources/read で全件照合と本文・付属資料の取得を行う。どちらの経路もない時に限り、許可済みの OCI で下記の RPC を使える。権限拒否は迂回しない。操作の許可は増えない。計画だけなら state に「計画のみ」を含め、実装・Git操作・レビューの実行はしない。後で実装へ移れば必ず再判定。読み取り専用で手順を確認する。

1. Amas MCP の tailnet-relay_skills_resolve を使う。OCI のシェルでの代替例（MCP の権限拒否は迂回しない）。下記の例を実際の依頼に置換。入力は JSON 1 行、出力を切らない。既存の依頼・設定で TypeSafe への送信が許可され、かつ外部送信可能な匿名要約だけを作れる場合は allowTypeSafe:true。匿名化だけでは同意とみなさない。許可不明・送信禁止・匿名化不能なら false、原文・秘密・コード・個人情報・医療情報は渡さない。state は目的・対象種別・段階のみ。
```sh
cd ~/.config/mise && node oci/mcp-usage/rpc.mjs skills_resolve <<'AMA_JSON' | python3 -c 'import sys,json;r=json.load(sys.stdin);print(r["mode"],r["revision"],r["phase"],r["inferred"],r["deferred"],[(m["name"],m["sources"]) for m in r["matches"]],[m["name"] for m in r["candidates"]])'
{"state":"開発の方針相談と計画のみ","allowTypeSafe":true,"required":["decision-summary"]}
AMA_JSON
```
2. required は明示と複合依頼の必須名の和。Git git-workflow-by-stage、管理下変更 no-backup-under-git、実装前 research-before-implementation、Apple UI apple-design-review、敵対的レビュー adversarial-review、方針相談 decision-summary、作業の進捗と完了報告 report-progress-honestly。就寝中の自律進行は明示依頼のみ。mode=jev のみ外部判定成功。local・fallback 時も一覧で補う。
3. skills_list で全一覧を照合。matches と候補から必要な全件を選び URI ごとに一度、skills_read に {"uri":"skill://名前/SKILL.md"} を渡して本文を全文読む。今回必要な参照は一覧の resources の URI で skills_read_resource を使う。各呼び出しは上記ディレクトリの node oci/mcp-usage/rpc.mjs にメソッド名と標準入力 JSON。版が違えば再取得。長文は区間に分け末尾まで確認。取得・見出しだけで済ませず、実行前と報告前に適用を確認する。取得不能なら未確認点を明記し依存する操作だけ保留。

4. 判定・適用を分ける。現在の段階で必要な名前だけ required に指定。deferred は未取得で保留。OCI の audit.mjs の verifySkill で取得した全 contents の URI、revision、UTF-8 バイト数、SHA-256、分割時の範囲を一覧と照合する。inventory と同じ項目で選択元、全文確認、関連資料ごとの要否・結果、実際の適用または未適用理由を記録する。調査は一次資料の該当節を開き、判断との対応を残す。
