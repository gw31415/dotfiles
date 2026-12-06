# スキルの学習記録

self-improve スキル（`claude/plugins/dotfiles/skills/self-improve`）が、Ama の指摘や自分の失敗から直したスキルと、繰り返しから作ったスキル、`skill-review` が消した・削ったスキルの一覧。1 行 1 コミット（`skill-learn(...)` で始まる）。戻すときは「さっきの学習を戻して」と頼むか、そのコミットを `git revert` する。

これは記録で、指示ではない。

- 2026-12-06 dotfiles:publish-skill — クラウドのセッションで mise が無く skills:check が走らなかったので、代わりのコマンドを書いた（自分の失敗）
- 2026-12-06 dotfiles:reach ほか4つ — 1 回だけの呼び出しまで Code Mode にしていたのを、1 回はじか・2 回以上は Code Mode に直した（Ama の指摘）
- 2026-12-06 dotfiles:rex-cleanup ほか2つ — rex_exec が時間切れのあと capture だけで手を離し、終わったセッションが shell exited のまま残っていたので、その場で rex wait で終わりを待って読んで消す手順と、ラベル付きの残りも見分ける調べ方を書いた（Ama の指摘）
