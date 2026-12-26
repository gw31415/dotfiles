# 消去前の確認と検収

## 旧 Mac を消す前に

**復元リハーサルに失敗した項目、保存先が同じ端末だけの項目、未分類の作業コピーが一つでもあれば消去を止める。** 以下は所有者が非公開の隔離環境で行う。ログ、差分、パス一覧も秘密として扱う。

### Git の作業状態

1. IDE、同期、ジョブ、Git の書き手を止める。各 clone の `git worktree list --porcelain` にある全 worktree とサブモジュール、入れ子の repo で以下を実行。保存前と復元後に同じ Git 版で実行し、出力を別の暗号化領域で照合する。各 worktree 直下で、RESTORE に確認済みの restore ディレクトリ、DOTFILES_PYTHON に確認済みの Python 3.11 以上の実体を絶対パスで指定する。OUT は repo 外の対象別の未使用絶対パス。失敗したら中断する。

```sh
(
  set -eu
  umask 077
  mkdir "${OUT:?}"
  export GIT_OPTIONAL_LOCKS=0
  git rev-parse --absolute-git-dir --path-format=absolute --git-common-dir > "$OUT/dirs"
  git worktree list --porcelain > "$OUT/worktrees"
  git rev-parse HEAD > "$OUT/head"
  git show-ref > "$OUT/refs"
  git stash list --format='%H' > "$OUT/stashes"
  git reflog show --all --format='%H' > "$OUT/reflogs"
  git ls-files --stage -z > "$OUT/index"
  git diff --binary --no-ext-diff --no-textconv --cached HEAD > "$OUT/staged"
  git diff --binary --no-ext-diff --no-textconv > "$OUT/unstaged"
  git ls-files -z --others --exclude-standard > "$OUT/other"
  git ls-files -z --others --ignored --exclude-standard > "$OUT/ignored"
  git fsck --full
  "$DOTFILES_PYTHON" -ISB "$RESTORE/manifest.py" "$(pwd -P)" > "$OUT/worktree.jsonl"
  gitdir=$(git rev-parse --absolute-git-dir)
  common=$(git rev-parse --path-format=absolute --git-common-dir)
  "$DOTFILES_PYTHON" -ISB "$RESTORE/manifest.py" "$gitdir" > "$OUT/gitdir.jsonl"
  "$DOTFILES_PYTHON" -ISB "$RESTORE/manifest.py" "$common" > "$OUT/common.jsonl"
  touch "$OUT/complete"
)
```

   manifest.py は隠しファイルを含む全パス、種別・モード、uid/gid、通常ファイルの SHA-256、リンク先、拡張属性、Mac の flags・ACL を記録する。リンク先の実体や外部ストレージは別の対象として同じ方法で記録する。未分類の特殊ファイル、読取り失敗や complete の欠落は不合格。時刻、ハードリンクの共有関係、アプリ内部の整合性は別途確認する。Mac の属性取得は実機リハーサルが必要。

2. 端末外の暗号化ボリュームへ、停止中の作業ディレクトリ全体と dirs の Git 管理領域全体を、隠しファイル・属性・リンクを保つファイルシステムのスナップショットで保存する。共通の objects、refs、logs、worktrees 配下の HEAD と index、stash の過去分、未追跡・ignore の実体も含める。外部の alternates、LFS、リンク先、別 volume、部分 clone の未取得物は個別に確保。除外対象は別の暗号化経路で復元を実証する。秘密や私的な差分を公開用履歴・bundle に混ぜない。bundle だけでは作業状態は戻らない。
3. 元のディスクもネットワークも接続しない使い捨て環境へ同じ絶対パスで復元し、リンクと管理領域が隔離先を指すことを確認。再度上の出力を採り `test -f "$BEFORE/complete" && test -f "$AFTER/complete" && diff -r "$BEFORE" "$AFTER"` で一致、各 HEAD・stash の `git cat-file -e "$oid^{commit}"` と fsck の成功、実ファイルのハッシュ・属性・リンク先の一致を確認。特に other と ignored は名前だけでは内容を確認できない。未取得物、未解決競合、進行中の操作があれば個別に復元を試すまで保留。

### Git 以外

非公開の台帳に「対象、所有者、保管先、最終成功日時、復元先、復元テスト結果」を記録する。**重要項目を別環境で復元できるまで消去しない。** Git の作業コピー、同期中のフォルダ、鍵と暗号文が同じ端末にしかない状態では不十分。

| 区分 | 確認するもの |
|---|---|
| 再取得できないデータ | 書類・写真の原本とクラウド未同期分、会計・学習・音楽データ、ブラウザのローカルプロファイル、メール、VM・OrbStack volume、DB の整合性のある書き出し、独自フォント・ライセンス。アプリごとに開いて件数・最終更新を照合 |
| 日本語入力 | ~/.local/state/neoskkd の userdict-goda.jsonl・userdict-amacskk.jsonl・device 等の永続データ、~/.skk の個人辞書・user-jisyo.utf8.order。/Volumes/GodaSKK は RAM 上の受け渡し用。未取り込み語を確認し、socket・同期相手をバックアップ扱いしない |
| 再認証 | Apple Account、復旧コード・別端末、キーチェーン、パスワード管理、GitHub、Claude/Codex、ストア購入、Tailscale、Cloudflare、ブラウザ連携。履歴やトークンを他のエージェントに渡さない |
| 鍵・署名 | SSH/GPG の再発行と登録先、ハードウェア鍵、pi/with-agent.sh の Mac 経路が想定する ~/.ssh/id_ecdsa_sk と /usr/lib/ssh-keychain.dylib（config.macos.toml の SSH_SK_PROVIDER は mise 環境用。mise は SSH 設定や鍵を復元しない）、Developer ID の秘密鍵・証明書、notarytool プロファイル、~/.config/rclone/rclone.conf の暗号化設定または各 remote の再構成手順と Keychain の rclone-config。端末依存鍵は別経路で再登録できるか確認 |
| 外部保管 | cloudflare/machine-secrets/secrets.json は OCI の presence 設定・JuiceFS 鍵、Pi の homectl 設定・HomeKit 状態だけ。Mac は対象外。実データ、鮮度、復号、アカウントへの再入場は別確認。Pi の転送は OCI 経由で、既存データがあると復元が止まる |

## 何が固定されるか

Python 3.11 以上で、checkout のルートから `python3 -ISB restore/inventory.py` を実行する。config と対応する lock のキー、specifiers、数値版、aube/uv の付随ファイル、リンク元の存在を検査する。先頭の macos+oci、macos、oci は宣言元を示す。tools 行の OS は URL と checksum の記載範囲で、末尾には設定の OS 制限があれば併記する。env・wrappers・tool_alias は値を出さずキーと依存を示す。これは設定の一覧なので、適用状態は `mise bootstrap status` と実機で確認する。

- mise 自体、CLT、Homebrew、tap、cask、MAS は別管理で変動する。mise の latest もロック更新で変わる。npm は aube、pipx は uv、conda は lock 内の依存も必要。Rust、cargo-binstall、Go、Ruby、.NET 等はバックエンド別に確認。eza のロックと現行レジストリには差がある。全件を一括で更新しない。
- flake.lock は nixpkgs と nix-darwin の rev と narHash、pez-lock は commit、Go は各 go.mod/go.sum とローカル replace を確認。rsplug の取得先には未固定のものがある。生成した init.lua、Go バイナリ、モデル、shims は再生成する。files/lindera-ipadic と kana-rule.conf は追跡済み入力として残す。

## ラッパーの検収

~/.zshenv の配置後とツール変更後に次を実行する。ログイン時はシステム側の PATH 設定でも優先順が変わる。ここでは解決先だけを表示し、接続やビルドは行わない。

```sh
/bin/zsh -lc 'whence -a ssh tssh cargo rustc mbx'
/bin/zsh -c 'whence -a ssh tssh cargo rustc mbx'
```

各シェルの先頭候補を記録する。command-wrappers/bin の ssh は tssh と OpenSSH、cargo は Rust の cargo・rustc と mr-boxington（mbx）が必要。shim の存在だけで導入済みと判断しない。必要なツールを台帳で選択し、対応 lock と実行版、実体、意図した経路が両シェルで一致するまで当該機能は未検収のままにする。SSH の鍵・プロバイダの確認も別途必要。

## Mac の追加機能と停止条件

[Mac のセットアップ](macos.md) で選んだ機能を検収する。部分適用でもフックが動く。launchd・systemd だけを適用するときは、先に Go と必要なツールを導入し、`mise run automation:install` と `mise run services:build` を実行する。[dotops の詳細](../automation/README.md) を参照。

1. **CLI** — `mise config ls` に共通と macos のみ、`mise where python` と `mise which fd`、`/bin/zsh -lc 'command -v fd'` を確認。~/.config/mise 固定の参照が Go・Lua・hooks・tasks にある。fish は `/opt/homebrew/bin/fish -ic 'type mise'`。pez install/doctor は外部取得を確認後。GPG があると SSH_AUTH_SOCK が切り替わる。Android Studio と SDK、OrbStack は既存時だけ有効。ログインシェル変更は別判断。
2. **開発** — Git 設定は個人 ID、hunk、mergiraf、.NET の GCM shim、署名無効を含むため手動レビュー。gh の認証は mise と files/rsplug-gh の取得にも影響する。エディタは `nvim --headless +qa`、Go 1.27.4 以上、goda の初回ビルド、LSP と文法を確認。post-tools の go env 書き込み、cargo の vimdoc、kakehashi language、jisyo は独立に扱う。警告で続行する処理もある。
3. **GUI** — inventory の brew → cask → MAS を個別選択。購入済み Apple Account、容量、Xcode 初回起動・SDK 選択を確認。cask の adopt、FileView の postinstall による既存アプリ削除、post-packages の MAS 再実行・amacSKK・AudioRouter・Koe・pinentry 修正を事前レビュー。HackGen、AudioRouter の入出力デバイス名を照合。マイク、アクセシビリティ、入力監視、画面収録、自動操作、機能拡張等は必要なアプリだけ利用者が再承認。
4. **入力** — Dvorak と入力ソースを確認。amacSKK の cask とローカルビルドは選択制。後者は可変 main、Xcode、Developer ID、notarytool、staple、既存アプリ置換を伴う。jisyo は latest と同一リリースの SHA、neoskkd は固定モデルと SHA、`mise run services:build` で作るバイナリ（Go と Xcode の C++）、RAM disk に依存。辞書・学習を復元後に neoskkd の動作を確認。同期先はホスト固定。
5. **別途承認** — defaults は Dock/Finder、ホットキー、Rex、utiluti の関連付けを含む。post-tools の `dotops claude-settings` が Claude settings に awake、sandbox、mekiki、job-failures を書く。launchd は shims と固定 PATH に依存。rsplug-watch、辞書系、WakepiScreenlock のアプリ置換、Rex 監視・回収、Chrome 拡張と MCP、トンネルを一括で有効化しない。Chrome 本体・拡張トークン、tailnet・DNS、トンネル設定と再発行、アプリごとのログと権限を所有者が確認。
6. **Nix** — Nix と flakes は独立導入。nix/env.nix の AmacBook、ama と実機の `scutil --get LocalHostName`、`id -un` を照合。aarch64-darwin のみ。承認済みテスト環境で `nix build --no-link --no-write-lock-file .#darwinConfigurations.AmacBook.system`。switch は別審査。フォント以外に trusted-users、PAM、画面共有、Tailscale、索引・更新も変わる。

## プロファイル別の完了条件

- **新規 Mac** — 空のテストアカウントの対話 zsh -f で各ブロックを貼り付け、 [macOS の初期設定](macos.md) を通し、選択した範囲で status → 再適用 → status。Git 差分なし、既存ファイル保持、再ログイン後の PATH、必要データの復元を確認。Linux での疑似試験と分けて記録する。
- **OCI** — Linux arm64、共通 + oci のみ。Linux fish、~/.gitconfig、共有 Nix パッケージ、systemd user と OS 側の unit・apt を分ける。cloudflared、JuiceFS の DB・R2 環境、外部 clone・永続状態、トンネルと認証は別管理。実機担当が既存 unit と timer の状態を確認。macos モジュールを選択しない。
- **Pi** — [作り直す場合は Mac で mise run pi:recover](../pi/README.md)。Pi 上にこの checkout は不要。操作元の uvx/pyinfra 3.11.3、pi/with-agent.sh、MagicDNS、SSH 承認、inventory のユーザーを確認。ARMv6 の wakepi_bin、homectl_dist（外部ソース、Zig、MuPDF）、tailnet_gate_bin を照合。pi:apply の dry も接続を伴う。担当者が別途差分を確認し、ペアリング復元後に HomeKit と周辺機器を検収。
