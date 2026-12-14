# dotfiles の復元

**消去前に [復元台帳](restore/README.md) の隔離復元と照合を完了する。未検証なら消去しない。** 対象は Apple Silicon の新規の標準ホーム、標準 XDG、Homebrew は /opt/homebrew。Intel、Rosetta、別 prefix、別の設置場所は対象外。OCI と Pi は従来の別経路を使う。

**パッケージを入れ直しても Mac のデータは戻らない。** この repo の外部保管目録に Mac の項目はない。未送信の Git 作業、未同期の写真・書類・メール、アプリのローカル DB・コンテナ・VM、個人辞書と学習履歴、キーチェーン・署名鍵・復旧手段は別途確保する。同期先や別端末から復元できるかも個別に試す。端末固有の鍵は再登録経路が必要。消去を許可する自動判定はない。

## 新しい Mac

1. 標準の Terminal で `/bin/zsh -f` を開き、`xcode-select --install` を完了する。Git は CLT 付属品を使う。完全な Xcode、Nix、fish は不要。
2. 下の REV を手元でレビュー済みの取得可能なコミットに置き換える。レビュー済みの完全な SHA を使う。既存ディレクトリには clone しない。未公開の変更は別途検証済みの Git bundle から取得する。
3. [Homebrew 公式手順](https://docs.brew.sh/Installation) で標準 prefix に導入。シェル設定の追記は不要。mise は 2026.11.9 で CLI を確認。導入直後に下の手順で版とオプションを確認する。

```sh
(
set -eu
xcrun --find git
xcrun --show-sdk-path
REV='<reviewed commit>'
mkdir -p "$HOME/.config"
test ! -L "$HOME/.config" && test ! -e "$HOME/.config/mise" &&
  test ! -L "$HOME/.config/mise" &&
  /usr/bin/git clone --no-checkout https://github.com/gw31415/dotfiles.git "$HOME/.config/mise" &&
  /usr/bin/git -C "$HOME/.config/mise" checkout --detach "$REV" &&
  test "$(/usr/bin/git -C "$HOME/.config/mise" rev-parse HEAD)" = "$REV"
)
```

各ブロックで失敗したら止める。復元中は一人だけがこの checkout とホームを変更する。

**base を選ぶ前に**、既存の files/zshenv は ~/.local/share/mise/command-wrappers/bin を PATH の先頭に置く。Python だけの導入でも mise が ssh・cargo ラッパーを生成することがある。新しい zsh では依存の導入前にラッパーが選ばれ得る。tssh、Rust と mr-boxington は自動導入しない。影響を許容できない場合は check python で止める。base 後は [コマンドの検収](restore/README.md#ラッパーの検収) が済むまで ssh・cargo を使う作業を保留する。

```sh
(
set -eu
cd "$HOME/.config/mise"
./bootstrap
./bootstrap apply profile
./bootstrap check profile
/opt/homebrew/bin/brew install mise
/opt/homebrew/bin/mise --version
/opt/homebrew/bin/mise install --help
)
```

`--locked` がなければ中止する。2026.11.9 以外では、先に別の隔離環境で確認済み Python 3.11 以上と同じ版の mise を用いて、後述の隔離テスト（実際の mise のオフライン検査を含む）を通す。

```sh
(
set -eu
cd "$HOME/.config/mise"
./bootstrap plan python
./bootstrap apply python
./bootstrap check python
./bootstrap plan base
./bootstrap apply base
./bootstrap check base
/bin/zsh -lc 'command -v mise'
)
```

上の確認は子シェルで行う。元の zsh -f には .zshenv が反映されないため、続けるセッションで次を実行し、作業場所と mise の場所を確認する。gh や nvim は tools の検査後に使う。

```sh
cd "$HOME/.config/mise" &&
  export PATH="$HOME/.local/share/mise/shims:/opt/homebrew/bin:$PATH" &&
  pwd -P && command -v mise
```

- `./bootstrap plan 段階名` は CLT Git で入口・復元コードと共通および Mac の config/lock の実体を HEAD と照合後、標準コマンドで restore/phases の対象・依存とインストール対象の lock 版を表示。mise 導入前でも読める。lock は mise 生成の v4（行頭の [[tools.名前]] の次行に version = "版"）に限る。手で整形しない。配置可否や導入済み状態は判定しない。
- `check` と `apply` は依存を再検査。profile 以外は信頼済みの Homebrew mise と専用ホームが必要。設定一覧が共通と macos の二つ以外なら停止。mise の state と cache は一時領域、インストール先は実ホーム。check はオフラインで実物の解決と固定先の Python 起動を伴う。既存環境の安全な診断には使わない。Python の配布形式は bin/python3 が実体か同じ bin 内への相対リンクであることを想定。
- `apply` は不足分を追加する。リンク配置の失敗後は原因を確認して同じ段階から再開。別リンク、実体、壊れた導入先や shim は所有者が個別確認する。自動退避・削除・強制再導入はしない。撤回時はリンク先が一致する今回新規分だけを個別に外す。
- ディレクトリの共有前に HEAD と内容を照合する。リンク後の変更は即時反映される。常設 checkout は編集・生成に使わず、更新前後に再検査する。

### インストールの中断

初回の python は ~/.local/share/mise が存在しない場合だけ導入する。再実行時は起動前に記録の形式と Python 実体の Git ハッシュを照合し、版・解決先・Homebrew mise への shim を確認する。tools の初回導入前には Python 導入時の記録とツリー全体の内容・モード・リンクを照合する。他の mise 操作は後にする。導入後は選択した実行ファイルと両 lock の SHA-256 を記録し、tools の再検査と生成前に照合する。正常な再実行では install を呼ばない。

導入途中の失敗、記録の欠落、実体や shim の欠落・不一致は停止条件。専用ホームで今回新規作成したツリーか、他の作業や利用者データが混ざっていないかを確認する。所有不明なら中止。今回分と確認できた場合に限り、所有者が ~/.local/share/mise 全体を未使用の別名へ移して保持し、apply python → check python → 選択した段階の順にやり直す。途中で成功したツールも再取得する。記録を手直しして続行しない。

## 追加する段階を選ぶ

| 段階 | 事前条件と範囲 |
|---|---|
| tools | Python の後。取得にはネットワークが必要。plan の tools 行の CLI だけを `mise install --locked` で導入。Git の認証設定、Claude、GUI、サービスは含まない |
| fish | Python の後。 `/opt/homebrew/bin/brew install fish` 後、設定と補完を配置。ログインシェルは維持。プラグインは別途 |
| generate | tools の後。外部プラグインの取得とビルドを許可し、非公開分へのアクセスを確認。files/rsplug-gh が gh の認証を利用する |
| editor | generate の成功記録と入力・出力を照合後、 Neovim と kakehashi の設定を配置 |
| desktop | Python の後。 Ghostty、AudioRouter、amacSKK の設定のみ。アプリ本体と権限は別途 |

```sh
./bootstrap plan tools && ./bootstrap apply tools && ./bootstrap check tools
```

生成は別途判断。~/.cache/rsplug に既存のディレクトリ・別リンクがあれば停止する。新しい ~/.cache/.dotfiles-rsplug-* を生成用 HOME とし、検査済みの実行先と元の gh 設定を使う。成功後にだけキャッシュをリンクする。失敗時は表示された作業領域を残し、再実行は別の空の領域で行う。成功した領域は使用中なので消さない。入力や出力と記録が異なる場合は停止。Go モジュールや辞書を含む入力と init.lua の照合後も、外部プラグインの版、初回ビルドと起動は別検収。

```sh
./bootstrap plan generate && ./bootstrap apply generate && ./bootstrap check generate &&
  ./bootstrap plan editor && ./bootstrap apply editor && ./bootstrap check editor
```

**復元には ./bootstrap だけを使う。** Mac・Linux とも fish の `dot` は checkout 解決後、引数なしでも従来の全体 bootstrap。Mac の -d/-a はシステム変更を伴う。直接の `mise bootstrap`、全件 install、update、gc も復元経路から外す。

## 隔離テスト

check python で確認した実体を使う。以下の版は現 lock の例。別環境では確認済みの Python 3.11 以上の絶対パスを指定する。

```sh
export DOTFILES_PYTHON="$HOME/.local/share/mise/installs/python/3.15.3/bin/python3"
"$DOTFILES_PYTHON" -ISB tests/bootstrap.py
"$DOTFILES_PYTHON" -ISB tests/skills.py
```

Python 3.11 以上と Git を使う。Linux での疑似 Mac テストは実機の受け入れとは分ける。

## 共有スキル

```sh
export DOTFILES_PYTHON="$HOME/.local/share/mise/installs/python/3.15.3/bin/python3"
sh claude/skills-check.sh
sh claude/skills-check.sh claude dev
sh claude/skills-check.sh codex rex
```

上と同じ実体を指定し shim を通さない。引数なしは作業ツリーの静的検査。明示的に個人リンクを作る場合だけ計画コマンドに `--apply` を足す。常設 checkout の `mise run skills:check` は mise 自体の動作を伴うので読み取り専用検査には使わない。作業用 worktree では必ず上の sh を使う。アダプターは目録と共有先の HEAD との差や未管理ファイルがあれば停止。正本は目録の各ローカルプラグインの skills/名前/SKILL.md とその隣の参照資料。GitHub の外部プラグインは目録に残し取得しない。既存環境の mise 宣言による rex と motionscript のリンクも同じ参照先ならそのまま使える。

[Codex](https://developers.openai.com/codex/skills/) の個人用 ~/.agents/skills に常設 checkout から選択したディレクトリだけをリンクする。既存の別リンクや実体は変更しない。[Claude Code](https://code.claude.com/docs/en/plugins) は表示された `--plugin-dir` でレビュー済みのプラグインをセッションに読み込む。導入済みの同名プラグインとの重複を先に確認。個人用 ~/.claude/skills には書かない。

更新時は `git rev-parse HEAD` と差分、上の検査、クライアント再起動後の名前と変更内容を照合する。オフライン検査では外部版、クライアントのキャッシュ、Web への配布は未確認。公開・更新・アカウント操作は別途判断する。

並行作業は [引き継ぎ手順](restore/agents.md) を使う。
