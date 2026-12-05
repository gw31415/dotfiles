---
name: git-workflow-by-stage
description: リポジトリで Git・GitHub の操作（コミット・push・ブランチ作成・PR 作成・amend・rebase・force-push、リポジトリの作成や公開設定の変更など）をするときと、クラウドのセッションの GitHub 接続に操作を断られたときに使う。リポジトリの段階（試作・趣味か、共同開発・本番運用か）を判断し、PR を作るか main に直接 push するかなどの運用を決める。
---

# Git の運用はリポジトリの段階で決める

リポジトリを触るときは、まず段階を判断し、結論と根拠を 1 行で伝えてそのまま進める。承認は待たない。

例: 「試作段階と判断（作者は自分だけ、CI・リリースなし）。main に直接コミットして push します」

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

**共同開発・本番運用の兆候がある、または迷う場合**
- 慎重な通常運用にする。作業ブランチを切り、PR を作り、履歴を書き換えない。force-push しない。

## クラウドの GitHub 接続に断られたとき

クラウドのセッションの GitHub 接続が操作を断ったら（リポジトリの作成、公開設定の変更、`gh api` の 403・権限不足、対象外のリポジトリなど）、Ama に頼んで待たない。`reach` スキルの手順で OCI に入り、OCI の `gh` CLI で自分で実行する（claude.ai からは `rex_exec`、server `oci`）。

- 例: `gh repo create gw31415/<name> --private`、`gh repo edit gw31415/<name> --visibility public --accept-visibility-change-consequences`、`gh api -X PATCH repos/gw31415/<name> -f ...`
- 作ったリポジトリは、必要ならクラウドのセッションに `add_repo` でつなぎ、clone・push・PR は今までどおりクラウドの接続で行う。OCI の gh を使うのは断られた操作だけ。
- 実行したことは結果と一緒に 1 行で伝える。
- 取り消せない操作（リポジトリの削除、private から public への変更など）は、Ama が頼んだものだけを実行する。OCI に届かない（コネクタが無い、OCI が落ちている）ときだけ Ama に頼む。

## 優先順位

- ユーザーが判断に異を唱えたら、それに従う。
- リポジトリの CLAUDE.md や AGENTS.md の指示、実行環境が決めているブランチや push の制約（クラウドセッションの作業ブランチ指定など）は、このスキルより優先する。
- リポジトリごとの決まりがメモリにあれば、それも優先する（例: dotfiles は main に直接コミットして push、作業ブランチは取り込んだら消す）。
