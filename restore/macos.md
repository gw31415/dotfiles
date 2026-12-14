# macOS のセットアップ

Apple Silicon、標準ホーム、Homebrew の `/opt/homebrew` を想定する。Mac を消去する前に [個人データの保存と復元テスト](README.md) を済ませる。アプリを再インストールしても鍵やローカルデータは戻らない。

## 設定を取得する

[クイックスタート](../README.md#クイックスタート) で設定を取得済みなら次の節へ。新しい Mac では Terminal で `xcode-select --install` を完了し、[Homebrew](https://brew.sh/ja/) を導入してから実行する。

```sh
export PATH="/opt/homebrew/bin:$PATH"
brew install mise
mise -E macos bootstrap --adopt gw31415/dotfiles --only repos --save-env
mise config ls
```

[標準の bootstrap](https://mise.jdx.dev/cli/bootstrap.html) が `~/.config/mise` に clone し、`miserc.local.toml` に `env = ["macos"]` を保存する。このリポジトリは追加の `repos` を宣言していないため、初回はパッケージや dotfiles を適用しない。確認済みの checkout が既にある場合は `--adopt gw31415/dotfiles` を省く。共通と macos の設定だけが読み込まれていることを確認する。

各コマンドが失敗したらそこで止め、原因を解消してから同じコマンドを再実行する。競合したファイルは内容を確認し、`--force` で上書きしない。

## Nix と nix-darwin を導入する

[一部のツールと設定だけを使う](#一部のツールと設定だけを使う)場合はこの節と Tailscale の認証を省ける。Mac 全体を構築する場合は、App Store のインストール判定に使う Spotlight と、Chrome MCP が使う Tailscale を先に用意する。

Nix が未導入なら [公式の macOS 手順](https://nixos.org/download/) でマルチユーザー版をインストールし、Terminal を開き直す。既に導入済みならそのまま進む。

```sh
nix --version
scutil --get LocalHostName
id -un
```

[対象ホストとユーザー](../nix/env.nix) は `AmacBook` と `ama`。実機と異なる場合はここで止め、対象に合わせて設定と以下のホスト名を変更する。まず [flake.lock](../flake.lock) の固定版でビルドする。この段階ではシステム設定は切り替わらない。

```sh
cd "$HOME/.config/mise"
system=$(nix --extra-experimental-features 'nix-command flakes' build \
  --no-link --no-write-lock-file --print-out-paths '.#darwinConfigurations.AmacBook.system') &&
  test -x "$system/sw/bin/darwin-rebuild" && echo "$system"
```

出力されたストアパスと [適用内容](../nix/darwin.nix) を確認する。フォントと Tailscale に加え、Nix の信頼ユーザー、sudo の生体認証、画面共有、Spotlight、OS 更新のバックグラウンド取得も設定する。

### 既存の Mac で CLI の管理を移す

既存の Mac では `nixfmt`、`nil`、`comma`、`bindfs`、`gocryptfs` を先に mise で導入し、その後に `switch` する。新規セットアップでは後述の `mise bootstrap --only packages,dotfiles,tools` が同じパッケージを導入する。

```sh
mise --no-hooks bootstrap packages apply --dry-run brew:nixfmt nix:nil nix:comma nix:bindfs nix:gocryptfs
mise --no-hooks bootstrap packages apply brew:nixfmt nix:nil nix:comma nix:bindfs nix:gocryptfs
```

Mac と OCI の `nixfmt` は共通の [brew:](https://mise.jdx.dev/bootstrap/packages/brew.html#version-pins) で導入する。検証時は両方とも 1.5.0。版を指定すると mise がインストールをスキップするため、Homebrew の現行版を使う。

[mise の nix: パッケージ](https://mise.jdx.dev/bootstrap/packages/nix.html) はユーザーの Nix プロファイルに入る。nix-darwin がシステムの `nixpkgs` レジストリを `flake.lock` の版に合わせる。ユーザー側で上書きしていないか `nix registry list` で確認する。ロック更新後は `switch` してから `mise bootstrap packages upgrade --manager nix` で導入済みのパッケージを更新する。

### システム設定を適用する

初回は同じ Terminal でビルド済みの `darwin-rebuild` を使う。これで [nix-darwin](https://github.com/nix-darwin/nix-darwin#installation) を適用できる。

```sh
sudo "${system:?}/sw/bin/darwin-rebuild" switch --flake "$HOME/.config/mise#AmacBook"
```

次回以降は `sudo darwin-rebuild switch --flake "$HOME/.config/mise#AmacBook"` で再適用できる。

## Tailscale を認証する

Terminal を開き直し、初回は [tailscale up](https://tailscale.com/docs/reference/tailscale-cli/up) で表示される URL から認証する。接続済みなら `sudo tailscale up` は省く。

```sh
sudo tailscale up
tailscale ip -4
```

`chrome-mcp` はこの IPv4 アドレスで待ち受ける。取得できない場合は接続を確認してから LaunchAgent を有効にする。

## mise で開発環境を構築する

[変更対象と必要な権限](README.md#mac-の追加機能と停止条件) を確認し、App Store にサインインする。以下は GUI アプリ、Git の個人設定、Claude の設定とフックも含む。初回は [mise の実行順](https://mise.jdx.dev/bootstrap.html#how-it-runs) を考慮し、launchd とログインシェルの変更を後に回す。

```sh
mise config ls
mise bootstrap --dry-run
```

共通と macos の設定だけが読み込まれ、変更予定に問題がなければ適用する。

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

再ログインして fish と各アプリの動作を確認する。

```sh
/bin/zsh -lc 'whence -a nil nixfmt comma bindfs gocryptfs'
/opt/homebrew/bin/fish -lc 'type -a nil nixfmt comma bindfs gocryptfs'
```

以後は `mise bootstrap --dry-run` で確認してから `mise bootstrap` で全体を再適用できる。フックは毎回実行される。

## 一部のツールと設定だけを使う

必要なツールは名前で、[dotfiles](https://mise.jdx.dev/cli/dotfiles/apply.html) は配置先で指定する。以下の例では Go のビルドや Git フックの導入を省く。Python は復元の前提ではない。

```sh
mise install --locked fd fzf ripgrep jq bat
mise --no-hooks dot apply --dry-run ~/.config/fd/ignore ~/.config/freeze
mise --no-hooks dot apply ~/.config/fd/ignore ~/.config/freeze
mise --no-hooks dot status --missing ~/.config/fd/ignore ~/.config/freeze
mise which fd
```

`~/.zshenv` を配置すると ssh と cargo のラッパーが PATH の先頭になる。[解決先と依存](README.md#ラッパーの検収) を確認する。fish の補完はディレクトリごとリンクする。以前の復元で個別リンクを作った場合は、既存の補完を確認してから移行する。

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
