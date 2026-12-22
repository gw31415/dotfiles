---
name: git-workflow-by-stage
description: リポジトリで Git・GitHub の操作（コミット・push・ブランチ・PR・マージ・amend・rebase・force-push、リポジトリの作成や公開設定の変更）をするとき、クラウドのセッションの GitHub 接続に断られたときに使う。段階（試作・趣味か、共同開発・本番か）で、PR を作るか main に直接 push するかを決める。gw31415 の個人の repo は試作・趣味が既定。
---

# Git の運用はリポジトリの段階で決める

## リポジトリ固有の指定を先に確認する

Git 操作前に、対象の AGENTS.md、CLAUDE.md、CLAUDE.local.md にある `Git mode: careful` と、`git config --local --get amas.gitMode` の値を確認する。指定がなければ以下の材料で判断する。careful は共同開発と同じ扱いにする。判断に迷う場合も慎重に進める。

慎重な運用と判断した場合はその旨を一行で伝え、対象の通常の開発用 clone で `git config --local amas.gitMode careful` に記録する。ユーザーが段階を訂正したら同じ設定を `prototype` または `careful` に更新する。明示されたリポジトリの規約や保護設定は優先する。自動判定のためにプロバイダ固有のファイルは作らない。

リポジトリを触るときは、まず段階を判断し、結論と根拠を 1 行で伝えてそのまま進める。承認は待たない。

例: 「試作段階と判断（作者は自分だけ、CI・リリースなし）。main に直接コミットして push します」

この 1 行は、その会話でその repo を最初に触るときだけ書く。以後の報告では繰り返さない。

## 段階の判断材料

- 作者の数: `git shortlog -sn --all`（自分以外のコミットがあるか）
- CI: `.github/workflows/` などの有無、必須チェックや保護ブランチの有無
- リリース: タグ、GitHub Releases、パッケージとしての公開
- README: 利用者向けの説明、インストール手順、バッジがあるか
- ほか: 他人の issue や PR、fork、スター

## 段階ごとの運用

**試作・趣味の段階**（作者は自分だけで、利用者やリリースがほぼ無い）
- PR は作らない。main に直接コミットして push する。
- 区切りごとに、頼まれなくてもコミットして push してよい。
- amend、rebase、force-push（`--force-with-lease`）もしてよい。
- gw31415 の個人の repo（自作のプラグイン・アプリ・ツール・fork）は、下の兆候が無ければこの段階。ドラフト PR を作らない。
- 関連する直しは 1 つのコミットか 1 回の push にまとめる（CI を 1 回で済ませる）。
- 頼まれていない repo を作らない。プラグインの拡張や付属物は、まず同じ repo の中に置く。
- 設計を相談している間は実装を push しない。話がまとまってから入れる。
- 設計の理由はコミットメッセージに書く。design.md のような別の文書は古くなるので置かない。
- main に取り込み済みのブランチは、頼まれなくても消してよい（中身が main に入っていることを `gh api repos/<owner>/<repo>/compare/main...<branch>` の `behind` や `identical` で確かめてから）。消し方は下の「クラウドの GitHub 接続に断られたとき」の順番に従う。
- クラウドのセッションから GitHub に作業用ブランチ（`wip/...` など）を push しない。クラウドの接続はブランチを消せないので、消し残りが出る。途中の変更を OCI で試すときは、`git format-patch --stdout` の出力を `tailnet-relay_rex_file_write` で OCI に置き、OCI の clone で `git am` する。試し終えたら main に push する。

**共同開発・本番運用の兆候がある、または迷う場合**
- 慎重な通常運用にする。作業ブランチを切り、PR を作り、履歴を書き換えない。force-push しない。
- マージ済みのブランチを消すかはチームの決まり（リポジトリの「Automatically delete head branches」の設定、CONTRIBUTING など）に従う。決まりが見当たらなければ、自分が作ってマージされたブランチは消してよい。

## CI が赤いとき

- 落ちているチェックを「関係ない」「前から落ちている」「ほかの PR でも落ちる」として放置したり、そのままマージや完了の報告をしたりしない。どの PR でも落ちる失敗は、本物の不具合や環境のずれのことが多い。
- 原因を調べて直してから、マージする・完了と言う。今すぐ直せないときは、理由を Ama にはっきり伝えてどうするか聞く。

## クラウドの GitHub 接続に断られたとき

クラウドのセッションの GitHub 接続が操作を断ったら（リポジトリの作成、公開設定の変更、ブランチの削除、`gh api` の 403「not permitted through this proxy」・権限不足、対象外のリポジトリなど）、Ama に頼んで待たない。`reach` スキルの手順で OCI に入り、OCI の `gh` CLI で自分で実行する（claude.ai やクラウドのセッションからは Amas mcp の `tailnet-relay_rex_exec`、server `oci`）。

- 順番: まずクラウドの接続でその操作だけを試し、断られた応答（HTTP 403 など）を見てから OCI の gh に移る。ほかの操作（force-push など）と 1 つのコマンドにまとめない。
- 例: `gh repo create gw31415/<name> --private`、`gh repo edit gw31415/<name> --visibility public --accept-visibility-change-consequences`、`gh api -X PATCH repos/gw31415/<name> -f ...`、`gh api -X DELETE repos/gw31415/<name>/git/refs/heads/<branch>`
- 作ったリポジトリは、必要ならクラウドのセッションに `add_repo` でつなぎ、clone・push・PR は今までどおりクラウドの接続で行う。OCI の gh を使うのは断られた操作だけ。
- 実行したことは結果と一緒に 1 行で伝える。
- 取り消せない操作（リポジトリの削除、private から public への変更など）は、Ama が頼んだものだけを実行する。OCI に届かない（コネクタが無い、OCI が落ちている）ときだけ Ama に頼む。
- セッションの安全チェック（「denied by the Claude Code auto mode classifier」）に止められたのは、接続に断られたのとは別のこと。止められた操作は、OCI の gh を含むほかの道で試し直さない。何をしようとして止められたかを 1 行で伝え、その操作をする画面への直接のリンク（ブランチなら `https://github.com/<owner>/<repo>/branches`）を添えて Ama に任せる。

## 優先順位

- ユーザーが判断に異を唱えたら、それに従う。
- リポジトリの CLAUDE.md や AGENTS.md の指示、実行環境が決めているブランチや push の制約（クラウドセッションの作業ブランチ指定など）は、このスキルより優先する。
- リポジトリごとの決まりがメモリにあれば、それも優先する（例: dotfiles は main に直接コミットして push、作業ブランチは取り込んだら消す）。
