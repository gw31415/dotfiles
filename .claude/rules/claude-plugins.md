---
paths:
  - ".claude-plugin/**"
  - "claude/**"
  - "oci/plugins/**"
  - "pi/plugins/**"
  - "macos/plugins/**"
---

# Claude のスキルの置き場所

- 目録は `.claude-plugin/marketplace.json` (name: dotfiles) の 1 本。使うスキルは自作も他人のものもここに全部書く。配布とクライアントの更新確認は別に行う。zip のアップロードやローカルへの手置きはしない。
- 本体は、動くのに必要な環境のフォルダに置く: claude.ai だけで済むものは `claude/plugins/<plugin>/`、OCI が要るものは `oci/plugins/oci/`、Mac が要るものは `macos/plugins/macos/`、Pi が要るものは `pi/plugins/home/`。その下は `skills/<skill>/SKILL.md`。目録からは `./oci/plugins/oci` のような相対パスで指す。
- 新しく作るときは、できるだけ上の環境だけで動く形にする (claude.ai > OCI > Mac = Pi)。
- 1 つの repo の作業にしか要らないスキルは、その repo の `.claude/skills/` に置くプロジェクトのスキルにしてよい (目録には載せない)。別のプロジェクトでも要るようになったら目録に上げる。手順は self-improve スキル。
- 他のリポジトリにあるスキルは写さず、目録から `{"source": "github", "repo": "<owner>/<repo>"}` で指す。
- claude.ai 以外が実行場所のスキルは、本文の最初に「実行場所: oci」のように書く。別の環境からの入り方は `claude/plugins/dotfiles/skills/reach/SKILL.md` にまとめてあり、各スキルには書かない。
- プラグインを足したり動かしたりしたら 対象 checkout のルートで `sh claude/skills-check.sh` で確かめる。手順の詳細は `claude/plugins/dotfiles/skills/publish-skill/SKILL.md`。
- Claude 以外のエージェントにも要るスキル (Rex の CLI 用) は、同じフォルダを `sh claude/skills-check.sh codex <skill>` で確認し、明示的に選んだときだけ `~/.agents/skills/` にリンクする。`~/.claude/skills/` には置かない (同期された分と二重になる)。
- public なので、秘密の値・個人情報は置かない。public に置けないスキルは、名前も参照もこの repo に書かない (コミットメッセージやコメントにも)。
