---
paths:
  - ".claude-plugin/**"
  - "claude/**"
  - "config/agent-skills/**"
---

# Claude のスキルの置き場所

- この repo は claude.ai のプラグインマーケットプレイス (`.claude-plugin/marketplace.json`、name: dotfiles) を兼ねる。スキルは `claude/plugins/<plugin>/skills/<skill>/` に置き、push すると claude.ai と Claude Code (Mac・OCI) に同期される。zip のアップロードやローカルへの手置きはしない。
- プラグインを足したら `marketplace.json` の `plugins` にも足す。手順の詳細は `claude/plugins/dotfiles/skills/publish-skill/SKILL.md`。
- Claude Code 以外のエージェント用で同期では届かないもの (Rex の CLI 用スキル) だけ `config/agent-skills/` に置き、`config.macos.toml` の `[dotfiles]` でリンクする。
- public なので、秘密の値・個人情報は置かない。
