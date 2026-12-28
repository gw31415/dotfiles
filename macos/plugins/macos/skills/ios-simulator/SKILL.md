---
name: ios-simulator
description: Mac で iOS・iPadOS のシミュレーターを起動・操作するとき、アプリの動作確認・スクリーンショット・xcodebuild test をするときに、simctl より先に読む。同時に 1 台だけ動かす simlock の借り方と返し方、承認が要る直接の起動を扱う。Claude Duet や ChatGPT から Rex で Mac を使うときも同じ。
---

<!-- mcp-triggers: シミュレータ|simulator|simctl|simlock|xcodebuild|DeviceHub|XCUITest|UIテスト -->

実行場所: mac

# シミュレーターは simlock で借りる

Mac（16GB）で動かすシミュレーターは同時に 1 台。何かを起動する前に simlock で借り、空きが無ければ順番を待つ。simlock を使うのに承認は要らない。simlock を通さずに起動・操作するのは、Ama がその場で認めたときだけ（2026-12-25 Ama）。

```sh
export SIMLOCK_AGENT_ID=claude-k3p9-scorian   # Rex から使うとき。作業のセッション名と同じにする。Claude Code と Codex では自動なので書かない
simlock lease --platform ios --device "iPhone 17" --label scorian --detach --ttl 1h > lease.json
trap 'simlock release "$LEASE"' EXIT          # 1 本のスクリプトで済むなら、失敗して抜けても返るように
UDID=$(jq -r .device.address lease.json) LEASE=$(jq -r .lease.id lease.json) SET=$(jq -r .environment.SIMLOCK_IOS_DEVICE_SET lease.json)
simlock simctl install "$UDID" App.app
simlock simctl launch "$UDID" <bundle id>
simlock simctl io "$UDID" screenshot home.png
simlock simctl spawn "$UDID" log stream --level fault >/dev/null & HOLD=$!   # xcodebuild の間、使用中と数えさせる
xcodebuild test -scheme App -destination "platform=iOS Simulator,id=$UDID" \
  -DVTSimulatorSetLocation="$SET" -parallel-testing-enabled NO
kill "$HOLD"
simlock release "$LEASE"                      # trap を使わないときは、終わったらすぐ。失敗して抜けるときも
```

- 順番待ちの間、`simlock lease` は返らない。`rex_exec` は 45 秒で切り上げるので、作業のセッションで動かして結果をファイルに書かせ、後から読む。待ちの様子は `simlock list --requests`。待つ上限は `--timeout 10m`。
- 貸し出しは既定で 15 分。長い作業は `--ttl`（最大 4 時間）か `simlock lease renew "$LEASE"`。
- 返し忘れは simlock が片付ける。20 分使わなければ、期限が残っていても renew していても返る（`lease.idleAfterMs`）。使ったと数えるのは `simlock simctl` などだけで、xcodebuild は見えない。20 分を超えそうなテストは、上の `HOLD` のように `simlock simctl` を 1 つ動かしたままにする。自動の返却は保険なので、終わったら自分で返す。
- 途中で返されていたら（`simlock` が貸し出しは無いと言う）、借り直して入れ直す。`xcrun simctl` に切り替えない。
- 返すと端末は消える。次に借りるのは毎回まっさらの端末なので、アプリもデータも入れ直す。
- `-parallel-testing-enabled NO` を付ける。並列のテストは端末を複製し、simlock に数えられない 2 台目が動く。
- `-DVTSimulatorSetLocation` が無いと、xcodebuild は借りた端末を見つけられない。ビルドだけなら `-destination 'generic/platform=iOS Simulator'` でよく、借りなくてよい。
- ほかの借りている端末を消す `simlock nuke`・`simlock release --all` と、上限を変える `simlock config set` は、承認を得てから。
- 詳しくは `simlock instructions`、端末と版の一覧は `simlock catalog --platform ios`。

## 直接の起動・操作

`xcrun simctl` の list・listapps・appinfo・get_app_container・getenv 以外、行き先がシミュレーターの `xcodebuild test`、Simulator・DeviceHub を開く操作、それらを中で呼ぶスクリプトが当たる。

- **Claude Code**: hook（`dotops simlock-guard`）が承認の画面を出す。
- **Codex**: 通常の端末セットで、対象の UDID を明記した単独の `xcrun simctl shutdown <UDID>` と `xcrun simctl delete <UDID> …` は承認不要。借りた端末は引き続き `simlock release` で返す。それ以外は規則（`~/.codex/rules/simlock.rules`）が `xcrun simctl` と Simulator を開く操作に承認を求める。`xcodebuild test` とスクリプトは hook が止めるが、Ama が Codex の hook を信頼するまで動かない。
- **opencode**: `~/.config/opencode/opencode.jsonc`（dotfiles の外）で止める。
- **mcp.amas.dev の `rex_exec`・`rex`（Claude Duet、ChatGPT）**: 中継（`config/tailnet-relay`）が断る。必要なときは、理由を 1 行で伝えて承認を得てから、断りの文にある頭書きを付けて出し直す。承認なしに付けない。
- **computer use**: 止める仕組みは無い。自分で守る。

仕組みが見られないもの: `mise run`・`make`・`npm run` などのタスク、実行ファイルや変数に入れたコマンド、Xcode の画面での実行。これらで起きるときも、先に借りて行き先を渡す。

Ama が自分で起動した端末は simlock に数えられず、`xcrun simctl list devices booted` にだけ出る。止めない・消さない・使わない。動いていてメモリが足りないときは Ama に聞く。

## 既存のスクリプトを simlock に合わせる

行き先を名前で決め打ちしているスクリプト（`-destination 'platform=iOS Simulator,name=…'`）は、行き先と端末の場所を外から渡せる形にする。Ama の手元の実行は今までどおり動かす。

```sh
xcodebuild test -scheme App \
  -destination "${TEST_DESTINATION:-platform=iOS Simulator,name=iPhone 17}" \
  ${SIMLOCK_IOS_DEVICE_SET:+-DVTSimulatorSetLocation="$SIMLOCK_IOS_DEVICE_SET"} -parallel-testing-enabled NO
```

## 設定

同時 1 台などの設定は dotfiles の `config/simlock/config.json`。変えたら `simlock daemon restart`。導入と更新は mise（`simlock setup`・`simlock update` は使わない）。調子が悪いときは `simlock doctor`。
