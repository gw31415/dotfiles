# MCP 利用分析

OCI の mcp-usage が毎時17分に収集し、JSTで日付が変わった後の最初の成功時に再集計する。
mise run mcp:review でも再集計できる。結果は ~/.local/state/mcp-usage/review.json に上書きする。
保存期間は35日。日別ファイルは次の日次集計で期限切れの日を丸ごと削除する。停止中は次回成功まで残る。

- routes は従来の直近7日間の分析。mise run mcp:usage と mark の経路判定を維持する。
- usage はクライアント別の観測開始・終了（Unix ms）、件数、エラー率と所要時間。ChatGPT の詳細は導入後のみ。timed は時間の標本数。導入前の日別件数は routes.others に残る。クライアント名からモデルや会話は特定できない。
- summary はツール別の頻度とエラー、匿名の作業分類、モデルが選んだ手順を集計する。Cloudflare のログには引数がない。OCI の skills_resolve に届いた要約だけを固定の分類に変換し、本文や実行コードを保存しない。取得履歴はこの RPC 経由のみ。
- candidates は異なる3日以上の類似分類、出戻り語、複数日に利用されエラー3回以上のツールを抽出する。出戻り語には否定や予防の相談も含まれ得る。選択の観測期間30日以上かつ14日以上の利用日に選択・取得がない手順を棚卸しする。

候補の分類が同じでも目的が同じとは限らない。実際の手順や実装、参照元、障害時の用途を確認して、設定・自動化・ツール・テスト・手順の変更先を判断する。集計結果から直接コマンドを実行したり手順を消したりしない。

テストは node --test oci/mcp-usage/*.test.mjs oci/typesafe/*.test.mjs 。日次処理は oci/typesafe の既存の npm ci --ignore-scripts 環境を使う。

## AI による日次の見直し

ChatGPT の定期タスク「MCPの自律改善」が日次レポートを読み、実装・参照・過去の変更を突き合わせる。集計とAIの実行は別。AIが停止しても収集は続く。
dotfiles で python3 oci/mcp-usage/manage.py list を実行すると、基準コミットと区分が分かる。既存・ユーザー指定は protected。ユーザーが明示した場合だけ move NAME auto または move NAME protected で移す。区分はスキル直下の .auto-managed で記録し、移動しても URI は変えない。

自動変更は apply BASE create|update|retire NAME を使う。BASE は list の40桁の base。新規と変更は標準入力に SKILL.md 全文を渡す。先頭は ---、name、description の順。本文に独立した行で <!-- mcp-triggers: 語句1|語句2 --> の形で縦棒区切りで具体的な語句を指定できる（各4文字以上、先頭8個、正規表現不可）。既存への変更は必ず親コミットの区分で判定する。保護対象の提案はチャットで差分を示し、承認後に通常の手動コミットで反映する。付属資料や他の手順から参照がある廃止は個別審査に回す。復旧には該当コミットの git revert を使う。

テストは oci/mcp-usage で python3 -B -m unittest test_manage を実行する。ローカルの一時 origin だけに push する。

## 外部由来と検索

upstream は dotfiles の自動編集から除外する。OCI の Rex は一時ディレクトリを HOME と CLAUDE_CONFIG_DIR の親にし、rex skill setup --agent claude で得た .claude/skills/rex/SKILL.md を使う。Mac の MotionScript は mos skill の標準出力を使う。差分と新規権限を点検してから正本のバイト列をそのまま通常のコミットで同期する。CLI 本体の更新は別作業。

Mac の ~/.claude/skills は xcrun agent skills export --output-dir 一時ディレクトリ と照合し、既存の Apple 配布分のみ対象にする。ヘッダーのキー順の違いは無視。Claude のインストール済み公式プラグインは同じ配布元・スコープで更新する。dotfiles 目録で source がオブジェクトの項目は参照で、未導入なら勝手に導入しない。

python3 oci/mcp-usage/market.py mcp で公式カタログを版固定して照合。検索語はローカルのみ。marketplace-advisor の手順で本文を審査し、提案とインストールを分離する。

### Anthropic 公式プラグイン

Claude Code の user スコープで mcp-server-dev@claude-plugins-official と playground@claude-plugins-official を Mac・OCI に導入。共有 MCP の対象は build-mcp-server と playground のみ。外部プラグイン本体は Git に複製しない。週次更新時は公式配布元、追加権限、依存、実行ファイルを点検し、同じ配布元から claude plugin update で更新する。OCI で python3 -B oci/mcp-usage/official.py を実行し、正本の Git blob と全資料が一致したら official.json のみ更新コミット。更新前後で内容が異なる場合は差分を審査する。配信は Git の版に対応する SHA-256 一致時のみ。更新後は skills_list と skills_read_resource で両方を検証する。
