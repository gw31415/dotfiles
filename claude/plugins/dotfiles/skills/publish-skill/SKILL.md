---
name: publish-skill
description: gw31415 のスキルを作る・保存する・直す・移す・claude.ai や Claude Code に入れるときは、propose_skills のカードや zip、skill-creator より先に必ずこれを読む。スキルは dotfiles リポジトリ（github.com/gw31415/dotfiles）の目録に載せて配る。「スキルを保存して」「スキルにして」「今後も〜するようにして」「覚えておいて」をスキルで叶えるとき、「スキルを claude.ai に入れて」「このスキルを移して」「新しいスキルを作って配って」「他人のスキルを追加して」と頼まれたときに使う。
---

# スキルは dotfiles の目録で配る

使うスキルは、自作も他人のものも、dotfiles の `.claude-plugin/marketplace.json`（マーケットプレイス名 dotfiles）に全部書く。push すれば claude.ai（Web・デスクトップ・モバイル）と、同じアカウントでログインした Claude Code（Mac・OCI）に同期されるので、どの環境の Claude にも同じ一覧が届く。zip のアップロードや `propose_skills` のカード、ローカルへの手置きは使わない。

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
4. `mise run skills:check` で確かめ、main に直接コミットして push する（dotfiles は PR にしない）。mise の無いクラウドのセッションでは、repo のルートで `sh claude/skills-check.sh` を実行する（中身は同じ）。
5. claude.ai の反映: Customize → Plugins の dotfiles で「Check for updates」。これは Ama の操作で、Claude から押す手段は無いので、push したら https://claude.ai/customize/plugins を渡す。新しいプラグインはそこから「インストール」する（既存プラグインへのスキル追加なら不要）。マーケットプレイスが未追加なら Add → Add marketplace に `gw31415/dotfiles`。
6. Claude Code は起動時に同期する（v2.1.273 以降、claude.ai アカウントでログインしていること）。`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` を設定すると同期が止まるので付けない。動いている会話では `/reload-plugins`。
7. 同じスキルの古い版（アカウントの zip スキル、別に追加したマーケットプレイス、`~/.claude/skills/` の手置き）が残っていれば、新しい方が見えたのを確かめてから消す。二重に読み込まれるため。
8. 確認: `mise run skills:check` の警告が消えたか（OCI で Claude Code を一度起動した後）。`claude -p '使えるスキルの名前を列挙して' </dev/null` で `<plugin>:<skill>` が出るか。

## Claude 以外のエージェント

Codex など `~/.agents/skills` を読むエージェントにも要るスキルは、同じフォルダを `config.toml` の `[dotfiles]` で `~/.agents/skills/<skill>` にリンクする（rex がこの形）。`~/.claude/skills/` にはリンクしない。反映は `git pull` のあと `mise bootstrap dotfiles apply <リンク先のパス>` と対象を絞って実行する（Mac では全体の apply が macSKK のコピーで止まることがある）。

## やらないこと

- zip をアップロードしない（更新が止まり、履歴も残らない）。Ama が明示したときだけ使う。
- 他人のリポジトリのスキルを dotfiles に写さない。
- 別のマーケットプレイスを claude.ai に足して済ませない。目録に書く。
