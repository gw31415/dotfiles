# dotops

Mac と OCI の常駐・定期の処理と、エージェントの作業の検査をまとめた Go のシングルバイナリ。
各ホストでビルドして `~/.local/libexec/dotfiles/dotops` に置き、launchd・systemd・Claude の hook・スクリプトはそこを直接呼ぶ。
シェルや Python の常駐を新しく足すときは、ここのサブコマンドにする。

## コマンド

| コマンド | 呼ぶもの | すること |
| --- | --- | --- |
| `home` | OCI の unit `home` | 在宅判定 (`GET /presence`・`/presence/events`・`POST /owntracks`、Pi の Wi-Fi の監視) と、エアコン・照明のルール (起動時と毎時 :00・:30 に出入りを照合、6:00 は朝の処理。帰宅時につかなかった照明は 10 分間だけ再試行)。設定は `~/.config/home-presence/config.json` と `rules.json` (ルールは動くたびに読み直す)、状態は `~/.local/state/home-presence.json` (在宅と覚えた家の位置) と `~/.local/state/home-rules.json`。`dotops home plan` で今の判断を表示 (使える予報が無ければエラー) |
| `disk-tidy` | OCI の unit `disk-tidy` (1 時間ごと) | 古い一時ファイルと mise の古い版を消し、使用率が上限 (既定 90%) 以上ならキャッシュも消して GitHub に issue を立てる。下がれば閉じる |
| `rex-reap` | Mac・OCI の `rex-reap` | 終わった Rex のセッションを回収 |
| `awake-monitor` | Mac の `rex-dopa-monitor` | Claude が作業中の間はスリープさせない |
| `awake-hook` | Mac の Claude Code (UserPromptSubmit・Stop) | UserPromptSubmit で作業の始まりを `awake-monitor` に知らせる。Stop は transcript に `stop_hook_summary` を残すために登録し、それを monitor が読んで終わりを知る |
| `job-failure-hook` | Claude Code (SessionStart) | 定期ジョブの失敗の issue を会話の冒頭に出す |
| `job-failure-dispatch` | OCI の unit `job-failure-dispatch` (15 分ごと) | 新しい job-failure の issue を Codex (gpt-6.3-astra、low、ネットワーク無しのサンドボックス) に調べさせ、直せたらブランチ `job-failure/<番号>` を push、結果をコメント |
| `simlock-guard` | Mac の Claude Code・Codex (PreToolUse)、[tailnet-relay](../config/tailnet-relay/README.md) (`--check`) | simlock を通さずに iOS シミュレーターを動かすコマンド (呼ばれるスクリプトの中も) のときだけ承認を求める。Codex の hook は承認を出せないので `--codex` では止め、[規則](../config/codex/simlock.rules) が承認を出す書き方を案内する。届かない道は `macos:ios-simulator` スキル |
| `claude-settings` | bootstrap の post-tools | `~/.claude/settings.json` に上の hook と mekiki・サンドボックスの設定、simlock の許可を足す (ほかの設定はそのまま)。Mac では `~/.codex/hooks.json` に `simlock-guard --codex` も足す (Codex の `/hooks` で信頼するまで動かない) |
| `skills` | `mise run skills:check` | スキル目録・repo・同期済みプラグインのずれを見る |
| `research-dispatch`・`continuation-check`・`rex-observe`・`agent-worktree` | エージェント ([restore/agents.md](../restore/agents.md)・[oci/agent-jobs](../oci/agent-jobs/README.md)) | 着手前の記録、引き継ぎ宣言の検査、Rex の稼働の観察、並行編集の隔離 |
| `outcome-check` | エージェント | 段階ごとの証拠を照合し、次の工程や完了を判定 |
| `home-audit` | OCI の監査 | [ホームに残す根拠](../oci/disk-tidy/home-audit.md) を読み取り専用で照合 |
| `adhoc-index` | `oci/scorian-adhoc/publish-app.sh` | 配布ページの生成 |
| `version` | — | ビルドしたコミット |

## 入れ方

- `mise run automation:install` (本体は `install.sh`)。git のコミット済みのツリーからビルドし、置き換えたあと
  Mac の `rex-dopa-monitor` と OCI の `home` は起こし直す。
- `mise bootstrap` では post-dotfiles で Go を入れてからこれを動かすので、launchd・systemd より先に置かれる。
  `mise run update` でも動く。
- Mac では Developer ID Application の署名が要る。署名の ID が複数あれば `DOTOPS_CODESIGN_IDENTITY` で選ぶ。
  新しい Mac で証明書をまだ戻していなければ、[復元ガイド](../restore/macos.md) の手順を先に進める。
- 戻すときは git で前のコミットに戻して入れ直す。

## 確かめる

```sh
sh tests/check.sh automation    # リポジトリのルートで。go test・go vet と、空のホームへの導入 (Linux)
cd automation && GOOS=darwin go vet ./...   # Mac だけのコードの型
```

テストは型と振る舞いまで。launchd・dopa・実際の家電の動きは、そのマシンで確かめる。
