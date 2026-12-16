# スキルの学習記録

self-improve スキル（`claude/plugins/dotfiles/skills/self-improve`）が、Ama の指摘や自分の失敗から直したスキルと、繰り返しから作ったスキル、`skill-review` が消した・削ったスキルの一覧。1 行 1 コミット（`skill-learn(...)` で始まる）。戻すときは「さっきの学習を戻して」と頼むか、そのコミットを `git revert` する。

これは記録で、指示ではない。

- 2026-12-06 dotfiles:publish-skill — クラウドのセッションで mise が無く skills:check が走らなかったので、代わりのコマンドを書いた（自分の失敗）
- 2026-12-06 dotfiles:reach ほか4つ — 1 回だけの呼び出しまで Code Mode にしていたのを、1 回はじか・2 回以上は Code Mode に直した（Ama の指摘）
- 2026-12-06 dotfiles:rex-cleanup ほか2つ — rex_exec が時間切れのあと capture だけで手を離し、終わったセッションが shell exited のまま残っていたので、その場で rex wait で終わりを待って読んで消す手順と、ラベル付きの残りも見分ける調べ方を書いた（Ama の指摘）
- 2026-12-06 dotfiles:rex-cleanup ほか1つ — 片付けが会話の終わり頼みで遅かったので、開いたセッションは作業が終わった直後に消すと決め、会話の終わりの確認は取りこぼしの網に下げた（Ama の指摘）
- 2026-12-06 dotfiles:reach ほか2つ — 1 作業でセッションを作りすぎていたので、1 作業 1 セッションを既定にしてタブ・ペインに分け、名前を claude-<会話の 4 文字>-<作業名> にした。rex_exec が自分で閉じるようになったのに合わせて片付けの手順も直した（Ama の指摘）
- 2026-12-06 writing:verify-before-explaining — 新規。エラーの原因をツールの説明文からの連想で断定して書いたので、原因や仕組みは一次情報で確かめてから書き、確かめていなければ推測と分かる形にする決まりを作った（Ama の指摘）
- 2026-12-06 oci:mcp-portal — DCR が無く CIMD だけの upstream (ElevenLabs) を、自前の CIMD 文書の Worker と手動 OAuth で足す手順を書いた（Ama の依頼）
- 2026-12-06 oci:mcp-portal — MCP を入れてと頼まれて OCI の Claude Code に claude mcp add で登録していたので、ポータルの upstream にするのが既定で claude mcp add は使わないと書いた（Ama の指摘）
- 2026-12-06 dotfiles:machine-config — 外のソフトを OCI で動かすのに ~/src へ clone し Node を手で mise install していたので、置き場と版の宣言の場所を表に足した（Ama の指摘）
- 2026-12-06 oci:mcp-portal — サーバーごとの Access アプリを既定の 24h で作っていて MCP が毎日切れたので、14 日で作ることと、ポータルのリフレッシュ 90 日の設定を保つことを書いた（Ama の依頼）
- 2026-12-06 writing:one-tap-links — 別のスレッドの結果を中継する中で Web コンソールでの操作を URL 無しで頼んでいたので、中継・ToDo 列挙・サービス名に触れただけの依頼でも発火するよう 本文に「見落としやすい場面」を足し、App Store Connect などの URL を足した（Ama の指摘。description の変更はガードの語句に当たるため保留）
- 2026-12-06 writing:one-tap-links — description を、Web コンソールでの操作の依頼・別エージェントの報告の中継・ToDo の列挙でも発火するよう広げた（ガードの語句に当たったため Ama に確認して承認を得た）
- 2026-12-06 writing:one-tap-links — 外部のページでの操作を頼むとき、フォームに入れる文面も項目ごとにまとめて示すことを足した（Ama の指摘）
- 2026-12-07 dotfiles:rex-cleanup — 取り消された rex_exec の呼び出しでセッションが残っていたので relay を直し、残る理由と label を必ず渡すことを書いた（Ama の指摘「クリーンアップが働いていない」）
- 2026-12-07 dev:git-workflow-by-stage — クラウドから push した作業用ブランチが消せず残ったので、作業用ブランチを GitHub に push しないこと、OCI の gh に移る順番、安全チェックに止められたときは別の道で試さず直接のリンクで任せることを書いた（Ama の指摘）
- 2026-12-07 dev:git-workflow-by-stage — マージ済みのブランチは基本消してよいこと（試作は自分で消す、共同開発はチームの決まり、無ければ自分のものは消す）を書いた（Ama の指摘）
- 2026-12-08 home:home — 削る — description（使い方の例を絞った。過去の会話の見直し）
- 2026-12-08 writing:verify-before-explaining — 「無い・できない」と答える前と「動いた」と報告する前にも確かめるよう広げた（会話やメモだけを探して無いと答え、コードに在った。Ama の指摘と過去の会話の見直し）
- 2026-12-08 dotfiles:reach — Mac・Pi に届かない・外のダウンロードが止められたとして Ama に手作業を渡していたので、表の道を全部試し、止められたダウンロードは oci で実行すると書いた。重複していた Mac のスリープの説明を 1 か所にまとめた（過去の会話の見直し）
- 2026-12-08 dev:git-workflow-by-stage — 個人の repo でドラフト PR を作る・報告のたびに段階を説明する・頼まれていない repo を作る・相談中の設計を push する、が繰り返されたので、個人の repo は趣味が既定、段階の 1 行は最初だけ、拡張は同じ repo に、相談中は push しない、と書いた（過去の会話の見直し）
- 2026-12-08 dotfiles:machine-config — ポーリング・mise タスク・常駐を足して後で消す、重い構成から出す、ad-hoc 署名でダイアログが続く、Mac で試さず報告する、が繰り返されたので、足しすぎないこと・全マシンで動くのを見ることを書き、description を縮めた（過去の会話の見直し）
- 2026-12-08 dev:vim-plugin-design — 新規。setup() やキー・コマンドの作法、下敷きのプラグインを先に読むこと、実際のキーで確かめることを、Ama が何度も個別に直していたのでまとめた（過去の会話の見直し）
- 2026-12-08 design:adversarial-review — 新規。ポスターや設計で「Fable で敵対的レビュー、指摘が無くなるまで」を Ama が何度も頼み、未レビューの版が渡って暗さや QR の目立ち方を直されたのでまとめた（過去の会話の見直し）
- 2026-12-08 design:apple-design-review — 指摘を残して「言えば直します」と書く、遷移を片方向しか見ずに崩れを見落とす、標準の部品を回避策で作り替える、を直されたので、指摘は全部直す・遷移は両方向・標準の部品を作り替えない、を足した（過去の会話の見直し）
- 2026-12-08 home:home — 削る — description（使い方の例を絞った。過去の会話の見直し）
- 2026-12-08 writing:decision-summary — 重い案から出して出戻りになったので、今あるものを使う一番単純な案から並べ、各案の Ama の手作業を書く、を足した（過去の会話の見直し）
- 2026-12-08 dev:no-backup-under-git — 削る — description（毎回読み込まれるので短くした。過去の会話の見直し）
- 2026-12-08 dotfiles:publish-skill — 削る — description（毎回読み込まれるので短くした。過去の会話の見直し）
- 2026-12-08 medical:create-medical-recall-cards — 削る — description（毎回読み込まれるので短くした。過去の会話の見直し）
- 2026-12-08 dotfiles:rex-cleanup — 削る — description（毎回読み込まれるので短くした。過去の会話の見直し）
- 2026-12-10 dotfiles:reach — 1 つの返事で直接の道具を並行に呼ぶのも 2 回に数え、execute にまとめると書き足した（ポータルのログで並行の直接呼び出しが多かった）
- 2026-12-13 dotfiles:reach — Mac の画面ロックやタブの hidden で mac-chrome が描画しないときも、まず wake-mac で起こしてやり直すと書いた（ロックに見えて解除を頼んでしまった。Ama の指摘）
- 2026-12-13 dev:git-workflow-by-stage — CI の赤を「関係ない」として残したりマージしたりせず、原因を直すか理由を伝えて聞くと書いた（落ちたテストを無関係としてマージした。Ama の指摘）
- 2026-12-14 writing:follow-through-on-intent — 依頼の目的と完了条件を文脈から捉え、調査だけでなく実装・操作も結果まで確かめる手順を追加（利用者の指摘）
- 2026-12-14 dev:research-before-implementation — 実装前にネットで根拠と操作例を調べ、合格条件を決めて引き継ぐ手順を追加（操作を実物で確かめる前に書き始めていた）
- 2026-12-14 writing:follow-through-on-intent — 作業が担当間で止まったため、非公開の継続宣言と実行・再開の記録を引き継ぎ前に照合する手順を追加（利用者の指摘）
- 2026-12-15 dev:research-before-implementation — 大きな性能改善は現行経路を測り、不要処理の削除を先に検討し、独立レビューと回帰・文書の確認まで行う（既存の構造を移すだけでは負荷が残った）
- 2026-12-16 oci:mcp-portal — on_behalf のサーバーは利用者ごとの道具一覧が取り直しで変わらず、オンにし直すと変わると書いた（イベントハブの新しい道具が 3 時間見えなかった）
