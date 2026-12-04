---
name: publish-skill
description: gw31415 のスキルを claude.ai や Claude Code に入れるときに使う。zip のアップロードではなく、dotfiles リポジトリ（github.com/gw31415/dotfiles）をマーケットプレイスにして、その中のプラグインとして置く。「スキルを claude.ai に入れて」「このスキルを移して」「新しいスキルを作って配って」と頼まれたときに使う。
---

# スキルは dotfiles のマーケットプレイスで配る

claude.ai にスキルを入れるときは、zip のアップロードや `propose_skills` のカードより、dotfiles のマーケットプレイスを優先する。Git の履歴が残り、push すれば claude.ai（Web・デスクトップ・モバイル）と、同じアカウントでログインした Claude Code（Mac・OCI）に同期される。

例外: 他人のリポジトリにあるスキル（yomiyasu など）は、そのリポジトリを claude.ai でマーケットプレイスとして直接追加する。dotfiles に写さない。

## 置き場所

```
.claude-plugin/marketplace.json      # マーケットプレイスの目録（name: dotfiles）
claude/plugins/<plugin>/
  .claude-plugin/plugin.json         # {"name": "<plugin>", "description": "…"}
  skills/<skill>/SKILL.md            # スキル本体（references/ や scripts/ も同じフォルダに）
```

- プラグインは用途のまとまりで分ける（例: `home` は家電と Mac の起動、`medical` は医学の勉強、`dev` は開発の進め方、`dotfiles` はこのリポジトリの運用）。既存のプラグインに合うものはそこへ足し、合わなければ新しいプラグインを作る。
- スキルは claude.ai 上で `<plugin>:<skill>` の名前で見える。
- この repo は public。秘密の値、個人情報、非公開ソフトの入手手順は置かない。置けないスキルは claude.ai のアカウントスキルにする。

## 手順

1. `claude/plugins/<plugin>/skills/<skill>/` にスキルを置く。SKILL.md の frontmatter は `name` と `description`（いつ使うかを 1〜2 文、1024 文字以内）。
2. 新しいプラグインなら `claude/plugins/<plugin>/.claude-plugin/plugin.json` を作り、`.claude-plugin/marketplace.json` の `plugins` に `{"name", "source": "./claude/plugins/<plugin>", "description"}` を足す。
3. `jq . .claude-plugin/marketplace.json` などで JSON を確かめ、main に直接コミットして push する（dotfiles は PR にしない）。
4. claude.ai の反映:
   - マーケットプレイスは追加済み（Customize → Plugins に dotfiles がある）。Sync automatically が有効なら自動で取り込まれる。急ぐときは「Check for updates」。
   - 新しいプラグインはそのあと Plugins の一覧から「インストール」する（既存プラグインへのスキル追加なら不要）。
   - 未追加のときは Customize → Plugins → Add → Add marketplace に `gw31415/dotfiles` を入れる。
5. Claude Code は起動時に同期する（v2.1.273 以降、claude.ai アカウントでログインしていること）。`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` を設定すると同期が止まるので付けない。動いている会話では `/reload-plugins`。
6. 同じスキルのローカル版（`~/.claude/skills/`、`~/.agents/skills/`）やアカウントスキルが残っていれば消す。二重に読み込まれるため。
7. 確認: `claude -p '使えるスキルの名前を列挙して' </dev/null` で `<plugin>:<skill>` が出るか見る。claude.ai 側は Customize → Plugins でプラグインを開いてスキルが載っているか見る。

## やらないこと

- zip をアップロードしない（更新が止まり、履歴も残らない）。Ama が明示したときだけ使う。
- Mac や OCI のローカルにスキルを手で置かない。Claude Code 以外のエージェント専用で、マーケットプレイスでは届かないもの（Rex の CLI 用スキルなど）だけは、`config/agent-skills/<skill>/` に置き、`config.macos.toml` の `[dotfiles]` で `~/.agents/skills/` と `~/.claude/skills/` にリンクして Mac に配る（rex がこの形）。反映は Mac で `git pull` のあと `mise bootstrap dotfiles apply <リンク先のパス>…` と対象を絞って実行する（全体の apply は macSKK のコピーで「フルディスクアクセス」の無い端末だと止まる）。
