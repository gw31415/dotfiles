---
name: publish-skill
description: gw31415 のスキルを作る・保存する・直す・移す・claude.ai や Claude Code に入れるときに、propose_skills・zip・skill-creator より先に読む。「スキル化して」「スキルにして」「スキルを保存して」「claude.ai に入れて」「他人のスキルを追加して」で使う。
---

# スキルは dotfiles の目録で配る

使うスキルは、自作も他人のものも、dotfiles の `.claude-plugin/marketplace.json`（マーケットプレイス名 dotfiles）に全部書く。公開、クライアントへの導入、更新確認はそれぞれ別の操作。zip のアップロードや `propose_skills` のカード、ローカルへの手置きは使わない。

「スキル化して」の既定はこの目録を正本とする OCI 共有。最初に共有目録で同名・同用途の既存項目を確認する。ChatGPT 個人版など別のコピーは明示依頼時だけ作る。共有経路に障害があっても個人版で代替しない。

OCI への登録後は skills_list で対象と版を確認し、本文と必要な全付属ファイルを同じ版で読み戻す。ファイル名・サイズ・ハッシュを正本と照合する。配信対象外の拡張子があれば配布形式を直して再確認する。取得できるまで共有済みと報告しない。

## 置き場所

本体は、動くのに必要な環境のフォルダに置く。

| 動くのに必要なもの | 置き場所 | プラグイン |
|---|---|---|
| claude.ai だけで済む（文章の規則、手順など） | `claude/plugins/<plugin>/skills/<skill>/` | 用途ごと（`dev`、`writing`、`medical`、`dotfiles`） |
| OCI サーバーの CLI やファイル | `oci/plugins/oci/skills/<skill>/` | `oci` |
| Mac のアプリや設定 | `macos/plugins/macos/skills/<skill>/` | `macos`（最初の 1 つを置くときに作る） |
| 部屋の Pi（raspi-zerow） | `pi/plugins/home/skills/<skill>/` | `home` |
| 他のリポジトリにある | 写さない。目録から指す | そのリポジトリの名前 |

- 新しく作るときは、できるだけ上の行で済む形にする（claude.ai > OCI > Mac = Pi）。Mac でしか動かないものは、OCI や claude.ai から呼んでも実行できない。
- claude.ai 以外が実行場所のスキルは、本文の最初に「実行場所: oci」のように 1 行で書く。別の環境からの入り方は `reach` スキルにまとめてあるので、各スキルには書かない。
- スキルは `<plugin>:<skill>` の名前で見える。
- 例外はプロジェクトのスキル: 1 つの repo の作業にしか要らないものは、その repo の `.claude/skills/<skill>/` に置き、目録には載せない（`self-improve` が繰り返しから作るのはまずこちら。別のプロジェクトでも要るようになったら目録に上げる）。
- この repo は public。秘密の値、個人情報、非公開ソフトの入手手順は置かない。public に置けないスキルは、名前も参照もこの repo に書かない。

## 手順

1. スキルを上の表の場所に置く。SKILL.md の frontmatter は `name`（フォルダ名と同じ）と `description`（いつ使うかを 1〜2 文、1024 文字以内）。
2. 新しいプラグインなら `<場所>/.claude-plugin/plugin.json`（`{"name", "description"}`）を作り、目録の `plugins` に `{"name", "source": "./<場所>", "description"}` を足す。
3. 他のリポジトリのスキルは、目録に `{"name": "<そのプラグインの名前>", "source": {"source": "github", "repo": "<owner>/<repo>"}, "description"}` を足す。相手に `.claude-plugin/plugin.json` が無く `skills/` だけのときは `"strict": false, "skills": "./skills"` も付ける。
4. 先に README の「共有スキル」に従い、確認済みの Python 3.11 以上の実体を DOTFILES_PYTHON に絶対パスで指定する（shim は不可）。対象 checkout のルートで `sh claude/skills-check.sh` を実行する。常設 checkout は `mise run skills:check` でもよい。外部プラグインの版と導入先の状態は未検証として扱う。
5. `sh claude/skills-check.sh claude <plugin>` が示すコマンドで、レビュー済みのプラグインを Claude Code のセッションにだけ読み込める。更新時は新しいセッションで名前と内容を確認する。既存の個人設定・別配布のプラグインは触らない。
6. Codex は同じスキルディレクトリを参照する。`sh claude/skills-check.sh codex <skill>` で先に確認し、明示的に依頼されたときだけ常設 checkout で `--apply` を追加する。既存の別リンク・同名のディレクトリは利用者のものとして止める。
7. リモート公開やアカウント変更は別依頼を待つ。Web の更新は利用者が配布元と導入先でそれぞれ確認する。CI の成功や push だけで配布済みとは判断しない。
