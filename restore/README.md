# 消去前の確認と検収

## 旧 Mac を消す前に

```sh
git worktree list
git status --short --ignored
git branch -vv
git log --branches --not --remotes --oneline
python3 -B restore/inventory.py
```

各 clone と worktree で確認する。remote tracking は古い場合がある。公開先から別途取得できることを確かめる。未送信の履歴、stash、サブモジュール、未追跡・ignore 対象（ローカルの profile、環境ファイル等）を区別する。出力は公開しない。

非公開の台帳に「対象、所有者、保管先、最終成功日時、復元先、復元テスト結果」を記録する。**重要項目を別環境で復元できるまで消去しない。** Git の作業コピー、同期中のフォルダ、鍵と暗号文が同じ端末にしかない状態では不十分。

| 区分 | 確認するもの |
|---|---|
| 再取得できないデータ | 書類・写真の原本とクラウド未同期分、会計・学習・音楽データ、ブラウザのローカルプロファイル、メール、VM・OrbStack volume、DB の整合性のある書き出し、独自フォント・ライセンス。アプリごとに開いて件数・最終更新を照合 |
| 日本語入力 | ~/.local/state/neoskkd の永続データ、~/.skk の個人辞書・user-jisyo.utf8.order。/Volumes/GodaSKK は RAM 上の受け渡し用。未取り込み語を確認し、socket・同期相手をバックアップ扱いしない |
| 再認証 | Apple Account、復旧コード・別端末、キーチェーン、パスワード管理、GitHub、Claude/Codex、ストア購入、Tailscale、Cloudflare、ブラウザ連携。履歴やトークンを他のエージェントに渡さない |
| 鍵・署名 | SSH/GPG の再発行と登録先、ハードウェア鍵、~/.ssh/id_ecdsa_sk と Apple provider、Developer ID の秘密鍵・証明書、notarytool プロファイル、暗号化 rclone 設定と Keychain の rclone-config。端末依存鍵は別経路で再登録できるか確認 |
| 外部保管 | cloudflare/machine-secrets/secrets.json は OCI の presence 設定・JuiceFS 鍵、Pi の homectl 設定・HomeKit 状態だけ。Mac は対象外。実データ、鮮度、復号、アカウントへの再入場は別確認。Pi の転送は OCI 経由で、既存データがあると復元が止まる |

## 何が固定されるか

`python3 -B restore/inventory.py` は config と同じ接尾辞の mise lock のキー、aube/uv の付随ファイル、リンク元を検査する。表示する OS は URL と checksum の記載範囲。実行可能 OS や配布の継続は保証しない。manual は自動適用範囲外。Mac の補完は元のディレクトリ宣言から追跡ファイル単位に展開し、OrbStack の生成物をホームに分離する。旧ディレクトリリンクは競合として止める。

- mise 自体、CLT、Homebrew、tap、cask、MAS は別管理で変動する。mise の latest もロック更新で変わる。npm は aube、pipx は uv、conda は lock 内の依存も必要。Rust、cargo-binstall、Go、Ruby、.NET 等はバックエンド別に確認。eza のロックと現行レジストリには差がある。全件を一括で更新しない。
- flake.lock は nixpkgs と nix-darwin の rev と narHash、pez-lock は commit、Go は各 go.mod/go.sum とローカル replace を確認。rsplug の取得先には未固定のものがある。生成した init.lua、Go バイナリ、モデル、shims は再生成する。files/lindera-ipadic と kana-rule.conf は追跡済み入力として残す。

## Mac の追加機能と停止条件

[入口](../README.md) の check はその段階の配置・版だけを見る。以下は選んだものだけを順に検収する。従来の全体 bootstrap は tools より前に defaults・launchd・login shell に進む。部分実行でもフックの範囲を先に確認する。

1. **CLI** — `mise config ls` に共通と macos のみ、`mise where python` と `mise which fd`、`/bin/zsh -lc 'command -v fd'` を確認。~/.config/mise 固定の参照が Go・Lua・hooks・tasks にある。config/mise は .. へのリンクなので再帰コピーしない。fish は `/opt/homebrew/bin/fish -ic 'type mise; dot check base'`。pez install/doctor は外部取得を確認後。GPG があると SSH_AUTH_SOCK が切り替わる。Android Studio と SDK、OrbStack は既存時だけ有効。ログインシェル変更は別判断。
2. **開発** — Git 設定は個人 ID、hunk、mergiraf、.NET の GCM shim、署名無効を含むため手動レビュー。gh の認証は mise と files/rsplug-gh の取得にも影響する。エディタは `nvim --headless +qa`、Go 1.27.4 以上、goda の初回ビルド、LSP と文法を確認。post-tools の go env 書き込み、cargo の vimdoc、kakehashi language、jisyo は独立に扱う。警告で続行する処理もある。
3. **GUI** — inventory の brew → cask → MAS を個別選択。購入済み Apple Account、容量、Xcode 初回起動・SDK 選択を確認。cask の adopt、FileView の postinstall による既存アプリ削除、post-packages の MAS 再実行・amacSKK・pinentry 修正を事前レビュー。Ghostty 本体、HackGen、AudioRouter の BlackHole・VT-4・マイク名を照合。マイク、アクセシビリティ、入力監視、画面収録、自動操作、機能拡張等は必要なアプリだけ利用者が再承認。
4. **入力** — Dvorak と入力ソースを確認。amacSKK の cask とローカルビルドは選択制。後者は可変 main、Xcode、Developer ID、notarytool、staple、既存アプリ置換を伴う。jisyo は latest と同一リリースの SHA、neoskkd は固定モデルと SHA、Go、RAM disk、sha256sum（標準 shasum だけでは不足）に依存。辞書・学習を復元後に skkserv と neoskkd の動作を別々に確認。同期先はホスト固定。
5. **別途承認** — defaults は Dock/Finder、ホットキー、Rex、utiluti の関連付けを含む。post-defaults と post-tools は Claude settings に awake、sandbox、mekiki、job-failures を書く。launchd は shims と固定 PATH に依存。rsplug-watch、辞書系、WakepiScreenlock のアプリ置換、Rex 監視・回収、Chrome 拡張と MCP、トンネルを一括で有効化しない。Chrome 本体・拡張トークン、tailnet・DNS、トンネル設定と再発行、アプリごとのログと権限を所有者が確認。
6. **Nix** — Nix と flakes は独立導入。nix/env.nix の AmacBook、ama、/Users/ama と実機の `scutil --get LocalHostName`、`id -un`、HOME を照合。homeDirectory は他の固定参照を書き換えない。aarch64-darwin のみ。承認済みテスト環境で `nix build --no-link --no-write-lock-file .#darwinConfigurations.AmacBook.system`。switch は別審査。フォント以外に trusted-users、PAM、画面共有、Tailscale、索引・更新も変わる。

## プロファイル別の完了条件

- **新規 Mac** — 空のテストアカウントで [入口](../README.md) を通し、選択した各段階で check → apply 再実行 → check。Git 差分なし、既存ファイル保持、再ログイン後の PATH、必要データの復元を確認。Linux での疑似試験と分けて記録する。
- **OCI** — Linux arm64、共通 + oci のみ。Linux fish、~/.gitconfig、共有 Nix パッケージ、systemd user と OS 側の unit・apt を分ける。cloudflared、JuiceFS の DB・R2 環境、外部 clone・永続状態、トンネルと認証は別管理。実機担当が既存 unit と timer の状態を確認。Mac の入口は拒否する。
- **Pi** — Pi 上にこの checkout は不要。操作元の uvx/pyinfra 3.11.3、pi/with-agent.sh、MagicDNS、SSH 承認、inventory のユーザーを確認。ARMv6 の wakepi_bin、homectl_dist（外部ソース、Zig、MuPDF）、tailnet_gate_bin を照合。pi:apply の dry も接続を伴う。担当者が別途差分を確認し、ペアリング復元後に HomeKit と周辺機器を検収。
