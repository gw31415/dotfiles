# dotfiles の復元

消去前に [復元台帳](restore/README.md) を確認。対象は Apple Silicon の標準ホーム、標準 XDG、Homebrew は /opt/homebrew。Intel、Rosetta、別 prefix、別の設置場所は対象外。OCI と Pi は従来の別経路を使う。

## 新しい Mac

1. 標準の Terminal で `/bin/zsh -f` を開き、`xcode-select --install` を完了する。Git は CLT 付属品を使う。完全な Xcode、Nix、fish は不要。
2. 下の REV を手元でレビュー済みの取得可能なコミットに置き換える。既存ディレクトリには clone しない。未公開の変更は別途検証済みの Git bundle から取得する。
3. [Homebrew 公式手順](https://docs.brew.sh/Installation) で標準 prefix に導入。シェル設定の追記は不要。mise は 2026.11.9 で CLI を確認。別版は `mise install --help` の `--locked` と後述のテストを先に確認する。

```sh
xcrun --find git && xcrun --show-sdk-path
REV='<reviewed commit>'
mkdir -p "$HOME/.config"
test ! -L "$HOME/.config" && test ! -e "$HOME/.config/mise" &&
  test ! -L "$HOME/.config/mise" &&
  /usr/bin/git clone --no-checkout https://github.com/gw31415/dotfiles.git "$HOME/.config/mise" &&
  /usr/bin/git -C "$HOME/.config/mise" checkout --detach "$REV"
```

各行で失敗したら止める。復元中は一人だけがこの checkout とホームを変更する。

```sh
cd "$HOME/.config/mise"
./bootstrap                     # plan profile
./bootstrap apply profile       # miserc.local.toml の新規作成のみ
./bootstrap check profile
/opt/homebrew/bin/brew install mise
./bootstrap plan python
./bootstrap apply python        # mise.lock の Python、標準 tomllib
./bootstrap check python
./bootstrap plan base
./bootstrap apply base          # zsh、fd、freeze、lazygit の設定
./bootstrap check base
/bin/zsh -lc 'command -v mise'
```

各段階は `./bootstrap plan 段階名` で確認、`apply` で不足分を追加、`check` で欠落時に非ゼロ。前段が必要。plan/check ではインストールやリンク変更をしない。mise 自身のキャッシュは生じ得る。既存ファイル、別リンク、別プロファイルを検出したら、手動で内容と所有者を確認して同じ段階から再開する。自動退避・削除・掃除はない。撤回時は表示されたリンク先が一致する今回新規分だけを個別に外す。

## 追加する段階を選ぶ

| 段階 | 事前条件と範囲 |
|---|---|
| tools | ネットワークが必要。plan に出る CLI だけを `mise install --locked` で導入。Git の認証設定、Claude、GUI、サービスは含まない |
| fish | `/opt/homebrew/bin/brew install fish` 後、設定と補完を配置。ログインシェルは維持。プラグインは別途 |
| editor | tools の後、下記の初回生成に成功してから Neovim と kakehashi の設定を配置 |
| desktop | Ghostty、AudioRouter、amacSKK の設定のみ。アプリ本体と権限は別途 |

```sh
./bootstrap plan tools && ./bootstrap apply tools && ./bootstrap check tools
export PATH="/opt/homebrew/bin:$HOME/.local/share/mise/shims:$PATH"
# 外部プラグインの取得先とアクセス権を確認してから
sh files/rsplug-gh -i "$HOME/.config/mise/config/nvim_rsplug/*.toml"
./bootstrap plan editor && ./bootstrap apply editor && ./bootstrap check editor
```

Mac の fish では `dot` が plan profile、`dot check base` 等が同じ入口。旧 Mac 用の -h/-a/-d/-u は停止する。直接の `mise bootstrap`、`mise install` 全件、`mise run update`、`dot gc` は復元手順に含めない。Linux の dot は従来どおり全体に作用する。

## 隔離テスト

```sh
python3 -B tests/bootstrap.py
```

Python 3.11 以上と Git を使う。Linux での疑似 Mac テストは実機の受け入れとは分ける。

## 共有スキル

```sh
sh claude/skills-check.sh                  # ローカル全件。外部は external
sh claude/skills-check.sh claude dev       # このプラグインを読む起動コマンドを表示
sh claude/skills-check.sh codex rex        # リンク計画、または現在の一致
sh claude/skills-check.sh codex rex --apply
python3 -B tests/skills.py
```

Python 3.11 以上。常設 checkout では `mise run skills:check` も同じ検査。作業用 worktree では必ず上の sh を使う。正本は目録の各ローカルプラグインの skills/名前/SKILL.md とその隣の参照資料。GitHub の外部プラグインは目録に残し取得しない。既存環境の mise 宣言による rex と motionscript のリンクも同じ参照先ならそのまま使える。

[Codex](https://developers.openai.com/codex/skills/) の個人用 ~/.agents/skills に常設 checkout から選択したディレクトリだけをリンクする。既存の別リンクや実体は変更しない。[Claude Code](https://code.claude.com/docs/en/plugins) は表示された `--plugin-dir` でレビュー済みのプラグインをセッションに読み込む。導入済みの同名プラグインとの重複を先に確認。個人用 ~/.claude/skills には書かない。

更新時は `git rev-parse HEAD` と差分、上の検査、クライアント再起動後の名前と変更内容を照合する。オフライン検査では外部版、クライアントのキャッシュ、Web への配布は未確認。公開・更新・アカウント操作は別途判断する。

並行作業は [引き継ぎ手順](restore/agents.md) を使う。
