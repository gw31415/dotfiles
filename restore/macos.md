# macOS のセットアップ

Apple Silicon、標準ホーム、Homebrew の `/opt/homebrew` を想定する。Mac を消去する前に [個人データの保存と復元テスト](README.md) を済ませる。アプリを再インストールしても鍵やローカルデータは戻らない。

## 設定を取得する

[クイックスタート](../README.md#クイックスタート) を済ませたら次の節へ。新しい Mac では Terminal で `xcode-select --install` を完了し、[Homebrew](https://brew.sh/ja/) を導入してから実行する。

```sh
export PATH="/opt/homebrew/bin:$PATH"
brew install mise
mise -E macos bootstrap --adopt gw31415/dotfiles --only repos --save-env
mise config ls
mise bootstrap --dry-run
```

[標準の bootstrap](https://mise.jdx.dev/cli/bootstrap.html) が `~/.config/mise` に clone し、`miserc.local.toml` に `env = ["macos"]` を保存する。このリポジトリは追加の `repos` を宣言していないため、初回はパッケージや dotfiles を適用しない。確認済みの checkout が既にある場合は `--adopt gw31415/dotfiles` を省く。共通と macos の設定だけが読み込まれていることを確認する。

## 設定を適用する

各コマンドが失敗したらそこで止め、原因を解消してから同じコマンドを再実行する。競合したファイルは内容を確認し、`--force` で上書きしない。

### 一部のツールと設定だけを使う

必要なツールは名前で、[dotfiles](https://mise.jdx.dev/cli/dotfiles/apply.html) は配置先で指定する。以下の例では Go のビルドや Git フックの導入を省く。Python は復元の前提ではない。

```sh
mise install --locked fd fzf ripgrep jq bat
mise --no-hooks dot apply --dry-run ~/.config/fd/ignore ~/.config/freeze
mise --no-hooks dot apply ~/.config/fd/ignore ~/.config/freeze
mise --no-hooks dot status --missing ~/.config/fd/ignore ~/.config/freeze
mise which fd
```

`~/.zshenv` を配置すると ssh と cargo のラッパーが PATH の先頭になる。[解決先と依存](README.md#ラッパーの検収) を確認する。fish の補完はディレクトリごとリンクする。以前の復元で個別リンクを作った場合は、既存の補完を確認してから移行する。

### Mac 全体をセットアップする

[変更対象と必要な権限](README.md#mac-の追加機能と停止条件) を確認し、App Store にサインインする。以下は GUI アプリ、Git の個人設定、Claude の設定とフックも含む。初回は [mise の実行順](https://mise.jdx.dev/bootstrap.html#how-it-runs) を考慮し、launchd とログインシェルの変更を後に回す。

```sh
mise bootstrap --only packages,dotfiles,tools
mise dot status --missing
mise which gh
mise which nvim
```

`post-dotfiles` が Go と dotops を用意する。`post-tools` はサービスのビルドや辞書取得に失敗しても警告で続行するため、ログを確認する。必要なら `mise run jisyo` を再実行する。

GitHub の非公開プラグインにアクセスできるアカウントで認証する。新しいシェルを開く前に、現在のシェルにも shims を追加する。

```sh
export PATH="$HOME/.local/share/mise/shims:/opt/homebrew/bin:$PATH"
gh auth status
mise run services:build
mise run rsplug:generate
nvim --headless +qa
```

未認証なら `gh auth login` を済ませる。rsplug は通常の `~/.cache/rsplug` に生成する。以前の復元でこの場所がリンクになっている場合は、リンク先を確認し、使用中の生成物を削除しない。

最後に、必要な項目だけを適用する。トンネルの認証情報、辞書、アプリの権限などは別途用意する。

```sh
mise bootstrap --only macos-defaults
mise bootstrap --only macos-launchd-agents
mise bootstrap --only user
mise bootstrap status
```

再ログインして fish と各アプリの動作を確認する。以後は `mise bootstrap --dry-run` で確認してから `mise bootstrap` で全体を再適用できる。フックは毎回実行される。管理者権限が必要な設定は [nix-darwin の対象ホスト](../nix/env.nix) を確認してから `sudo darwin-rebuild switch --flake ~/.config/mise` で適用する。

## テスト

リポジトリ直下で `sh tests/check.sh restore` を実行する。Python 3.11 以上、Git、mise が必要。取得と部分適用は一時 HOME とローカル Git で検査する。Homebrew、launchd、ログインシェルの実動作は Mac で確認する。

## 共有スキル

```sh
mise run automation:install
sh claude/skills-check.sh
sh claude/skills-check.sh claude dev
sh claude/skills-check.sh codex rex
```

インストール済みの Go バイナリを使う。引数なしは作業ツリーの静的検査。明示的に個人リンクを作る場合だけ計画コマンドに `--apply` を足す。常設 checkout の `mise run skills:check` は mise 自体の動作を伴うので読み取り専用検査には使わない。作業用 worktree では必ず上の sh を使う。アダプターは目録と共有先の HEAD との差や未管理ファイルがあれば停止。正本は目録の各ローカルプラグインの skills/名前/SKILL.md とその隣の参照資料。GitHub の外部プラグインは目録に残し取得しない。既存環境の mise 宣言による rex と motionscript のリンクも同じ参照先ならそのまま使える。

[Codex](https://developers.openai.com/codex/skills/) の個人用 ~/.agents/skills に常設 checkout から選択したディレクトリだけをリンクする。既存の別リンクや実体は変更しない。[Claude Code](https://code.claude.com/docs/en/plugins) は表示された `--plugin-dir` でレビュー済みのプラグインをセッションに読み込む。導入済みの同名プラグインとの重複を先に確認。個人用 ~/.claude/skills には書かない。

更新時は `git rev-parse HEAD` と差分、上の検査、クライアント再起動後の名前と変更内容を照合する。オフライン検査では外部版、クライアントのキャッシュ、Web への配布は未確認。公開・更新・アカウント操作は別途判断する。

並行作業は [引き継ぎ手順](agents.md) を使う。
