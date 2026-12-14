---
name: machine-config
description: gw31415 のマシン（Mac・OCI サーバー・部屋の Pi raspi-zerow）の設定を変える、ツールや常駐を足す、手で直したものを残すときに使う。変更は dotfiles に宣言して main に push し、各マシンに当てる。「Mac に〇〇を入れて」「OCI に常駐させて」「dotfiles に反映して」と頼まれたとき、マシンに sudo・apt・brew・systemctl・launchctl・defaults で手を入れたときに使う。
---

# マシンの設定は dotfiles に宣言して当てる

Mac・OCI・Pi の 3 台は、dotfiles（github.com/gw31415/dotfiles、public）だけから作り直せる状態を保つ。マシンに入れる変更は、先に dotfiles に書いて push し、それを当てる。急ぎで手で直したときも、その作業の中で dotfiles に書き戻して push するまで終わりにしない。書き戻さない変更は、次に作り直したときに消える。

- main に直接コミットして push する。PR もブランチも作らない。
- 後方互換や移行手順は書かない。消すものは消し、履歴は Git に任せる。
- 書き換える前に `.bak` などのバックアップは取らない。dotfiles にあるものは Git から戻す（`no-backup-under-git` スキル）。
- コミットメッセージ・コメント・説明は日本語。
- 各マシンへの入り方（claude.ai からは `rex_exec`・`ssh_exec`、`rex -S mac` など）は `reach` スキルにある。

## 3 台と dotfiles の関係

| マシン | dotfiles の置き場所 | 読む module | 当て方 |
|---|---|---|---|
| mac（`amacbook`） | `~/.config/mise`（clone） | `config.toml` + `config.macos.toml` | `mise bootstrap`。root の設定は nix-darwin |
| oci（`oci-ama-private-work`） | `~/.config/mise`（clone） | `config.toml` + `config.oci.toml` | `mise bootstrap`。system service は `config.oci.toml` 冒頭の手順で手で |
| pi（`raspi-zerow`） | 置かない | — | Mac か OCI から `mise run pi:apply`（pyinfra。`pi/deploy.py`） |

module はマシンごとの git 管理外のファイル `miserc.local.toml`（`env = ["macos"]` / `env = ["oci"]`）で選ぶ。コミットしない。

## どこに書くか

まず「どのマシンで要るか」で config ファイルを、次に「何を変えるか」で書く場所を選ぶ。Mac と OCI の両方で要るものは `config.toml`、片方だけなら `config.<env>.toml`。arm64 Linux 向けの配布が無いだけなら `config.toml` に置き `os = ["macos", "linux/x64"]` で絞る。module の中の項目には `os` を付けない。

| 変えるもの | 書く場所 |
|---|---|
| CLI・言語ランタイム・LSP | `[tools]`（バックエンドの選び方は `.claude/rules/mise-tools.md`）。lock は config ごと（`mise.lock` / `mise.<env>.lock`） |
| 設定ファイル・symlink | 本体を `config/<名前>/` か `files/` に置き、`[dotfiles]` で `~/...` に張る |
| mise のタスク（ビルドや起動の手順） | `[tasks.<名前>]` |
| fish のプラグイン | `config/fish/pez.toml` を `pez` で変え、`pez-lock.toml` もコミット |
| Neovim のプラグイン | `config/nvim_rsplug/*.toml`（rsplug-watch が拾って再ビルドする） |
| goda.vim 系の設定（Go のモジュール） | `config/goda-*/`。`go build` の成果物はコミットしない。バイナリは開いている Neovim が変更と rsplug の新しい世代を拾って裏で作り直し、起動したときにも変わっていれば作り直す（`config/nvim/lua/workarounds/goda_rsplug.lua`、goda.vim の lua_start）。常駐・mise のタスク・コマンドは足さない |
| Mac の Homebrew・cask・App Store | `config.macos.toml` の `[bootstrap.packages]` |
| Mac の defaults | `[bootstrap.macos.defaults]`（反映に再ログインや `killall Dock Finder` が要るものがある） |
| Mac の常駐（ユーザー） | `[bootstrap.macos.launchd.agents.<名前>]` |
| Mac の root の設定・フォント・Tailscale・Nix のパッケージ | `nix/darwin.nix` |
| ログインシェル | `[bootstrap.user]`（どちらも fish） |
| 外のソフトを clone して OCI で動かすもの（他人の MCP サーバーなど） | clone は `~/.local/share/<名前>`（ホーム直下や `~/src` に置かない）。版の決まったランタイムは手で `mise install` せず、その repo の `mise.toml` に書く。起動は `[tasks.<名前>]`、常駐は下の units、clone の作り方は作り直す手順に |
| OCI の常駐（ユーザー）・タイマー | `config.oci.toml` の `[bootstrap.linux.systemd.units.<名前>]` |
| OCI の system 層（apt source、`/etc` のファイル、root の unit、sysctl、swap、tailscale serve など） | 秘密でないファイルの写しを `oci/<用途>/` に置き、`config.oci.toml` 冒頭の「サーバーを作り直す手順」に置き場所とコマンドを足す |
| Pi のパッケージ・ファイル・ユーザー・unit・許可コマンド | `pi/deploy.py`（pyinfra の operation）。置くファイルは `pi/files/` の下に実際のパスと同じ形で、apt source は `pi/apt/` |
| Pi に置くビルド物（wakepi・homectl・tailnet-gate） | 置かない。Mac か OCI でビルドして `pi:apply --data ...` で渡す（`pi/deploy.py` の先頭） |
| Claude のスキル | `publish-skill` スキルに従う |

- Pi の system 層は pyinfra で宣言できるので、手順に書くのではなく `pi/deploy.py` に operation として書く。OCI の system 層は今は手順と写しで持つ。`mise bootstrap` で宣言できるもの（user unit など）は bootstrap に寄せる。
- 新しく作った手順・写しは、実機のファイルと diff を取り、一致することを確かめてからコミットする。

## 足しすぎない

- 1 回きりの作業のために mise のタスク・コマンド・常駐を足さない。足す前に、今ある仕組み（Neovim の自動コマンド、既存のタスクや unit）で済まないかを見る。
- 変化を拾うのはイベント（フック、ファイルの監視）で。数十秒ごとに見に行くポーリングは使わない。
- 設計は一番単純な形から出す: 静的な単一のバイナリ、設定ファイルより引数、常駐なし、Tailscale の身元のほかに鍵やトークンを足さない。重い形は、単純な形で足りない理由を示してから。
- Mac で動かす自作のバイナリは最初から Developer ID で署名する（ad-hoc だと版を上げるたびにキーチェーンのダイアログが出る）。動いているバイナリは別名に置いてから `mv` で置き換える（Text file busy を避ける）。
- Ama に手でしてもらう作業は、文章ではなくそのまま貼れる fish のコマンドで渡す。

## 手順

1. **始める前に揃える。** 変えるマシンと作業する clone の両方で `git -C ~/.config/mise pull --ff-only`（クラウドのセッションなら手元の clone でも `git pull`）。別のスレッドが同じリポジトリを並行して触っているので、コミットの直前にもう一度 pull する。`git status` に知らない変更や未追跡のファイルがあれば、それは手で入った差分なので、勝手に消さずに中身を見て扱いを決める。
2. **dotfiles に書く。** 上の表の場所に書く。説明は設定のそばのコメントに書く（なぜ要るか、手で戻すものは何か）。
3. **当てる前に差分を見る。**
   - Mac・OCI: `mise bootstrap --dry-run`（別の module の分を見るなら `mise -E macos bootstrap --dry-run` / `mise -E oci bootstrap --dry-run`）。TOML を変えたら `python3 -c "import tomllib; [tomllib.load(open(f,'rb')) for f in ('config.toml','config.macos.toml','config.oci.toml')]"`。
   - Pi: Mac か OCI で `mise run pi:apply --dry`。
   - nix-darwin: `darwin-rebuild build --flake ~/.config/mise`。
4. **コミットして push する。** `git pull --rebase` してから `git push origin main`。push は当てる前でも後でもよいが、当てたまま push しない状態で作業を終えない。
5. **各マシンに当てる。** マシンの clone を `git pull --ff-only` してから:
   - Mac・OCI: `mise bootstrap`。範囲を絞るなら `mise bootstrap dotfiles apply <パス>`・`mise bootstrap tools`・`mise bootstrap packages apply` など（Mac の全体の apply は macSKK のコピーで止まることがある）。
   - Mac の nix-darwin: `sudo darwin-rebuild switch --flake ~/.config/mise`。sudo にパスワードが要るので、Ama に頼む。
   - OCI の system 層: 手順に書いたコマンドを `sudo` で実行する（OCI の sudo はパスワード不要。確認せず進めてよい）。
   - Pi: Mac か OCI で `mise run pi:apply -y`（claude.ai からは `rex_exec` の server `oci` か `mac`）。raspi-zerow 本体への SSH は Tailscale SSH の check で、ノードごとに確認が要る。切れていると止まるので、先に `ssh ama@raspi-zerow true` を流し、出た URL を Ama に承認してもらう。
6. **確かめる。** もう一度 `--dry-run`（Pi は `pi:apply --dry`）して差分が無いこと。常駐なら `systemctl --user status dev.mise.<名前>` / `launchctl list | grep <名前>`。OCI の写しは `diff oci/<…> /etc/<…>`。そのうえで変えたものが実際に動くことを、当てたマシンの全部（Mac と OCI など）で見る。報告には、dotfiles だけから作り直せる（`--dry-run` の差分が無い）かを 1 行で書く。
7. **ほかのマシンも pull しておく。** 変更が自分のマシンに関係なくても、Mac と OCI の clone を最新にしておく。clone が古いと次の作業がずれた状態から始まる。

## 手で直したときの書き戻し

障害対応などで先に手で直した（`sudo apt install`、`/etc` の編集、`brew install`、`defaults write`、`systemctl enable` など）ときは、同じ作業の中で:

1. 何を変えたかを書き出す（コマンド、変えたファイル、入れたパッケージ）。
2. 上の表の場所に宣言として書く。写しを置いたら実機と diff を取る。
3. `--dry-run` で差分が無いことを確かめる。差分が出るなら宣言の方を直す。
4. コミットして push する。メッセージに「手で入れた〇〇を dotfiles に戻す」と書く。

宣言にできないもの（秘密、ログイン、Pi だけが持つ状態）は、作り直す手順の ★ の行に「何をどこに戻すか」だけを書く。

## dotfiles に入れないもの

この repo は public。下のものは値を置かず、作り直す手順に「何を・どこに・どう戻すか」だけを書く。

秘密のうち、一時的なものと発行し直すのが簡単なもの（ログイン、トンネルの資格情報など）は控えず、作り直すときに発行し直す。それ以外（取り直すのが手間な鍵やペアリング、設定と一体の秘密）は Cloudflare Secrets Store に控える（2026-12-05 Ama）:
- 一覧と仕組みは `cloudflare/machine-secrets/`（`secrets.json` に名前・マシン・パスを足し、`node secrets.mjs deploy` で Worker を当て直す）。cf のログインがある OCI で動かす。
- 控える: OCI は `mise run secrets:save`、Pi は Mac か OCI で `mise run pi:secrets-save`。戻す: `secrets:restore` / `pi:secrets-restore`。
- 控えてあるものを変えたら、同じ作業で save し直す。
- bot の `.env` と DB は bot repo の `deploy/backup` が別に控えている。

- **秘密**: トークン、鍵、`.env`、ログイン（gh、Claude Code、Tailscale、cloudflared）。例: `~/.config/mcp-bridge/` の tunnel.json・tunnel.yml、`~/.config/tailnet-relay/tunnel-token`、Tuya の鍵、HomeKit のペアリング。手順では ★ を付ける。
- **個人情報**: 家の位置、端末の MAC アドレス、tailnet の名前。
- **非公開ソフトの入手方法**: クローズドベータなど、公式に公開されていない配布 URL・apt source・鍵・インストール手順。設定（defaults、設定ファイル、unit の drop-in）は置いてよい。公式の Web やリリースで公開されている入手方法は書いてよく、書くときは出典の URL を添える（例: Rex は 2026-12 に正式公開されたので、公式の install.sh と Homebrew cask を書いている）。
- **非公開のスキルや資料**: 名前も参照もこの repo に書かない（コミットメッセージにも）。
- **外のサービスの状態**: Cloudflare（MCP ポータル、Tunnel、Worker、R2、Secrets Store）、Tailscale の ACL・ノード、claude.ai のコネクタやマーケットプレイスの登録、OCI の Security List。dotfiles では宣言できないので、手順やコメントに「どこで何を設定しているか」と作り直し方を書く。値や ID のうち秘密に当たるものは書かない。変えたら、その説明も同じコミットで直す。
- **データ**: SKK の辞書、bot の DB、作業ディレクトリ。取り直せるものは取り直す手順（`mise run jisyo` など）を、控えがあるものは戻し方を書く。

## やってはいけないこと

- マシンに手を入れて、dotfiles に書かないまま作業を終える。
- 書いたけれど push しない、push したけれど当てない（当てられないなら、何が残っているかを Ama に伝える）。
- 秘密や個人情報をコミットする。誤ってコミットしたら、push 前なら取り消し、push 後なら Ama に伝えて値を発行し直す。
- `miserc.local.toml` をコミットする。
- マシンの clone で `--force` の push や履歴の書き換えをする。
