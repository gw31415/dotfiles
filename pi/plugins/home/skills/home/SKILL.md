---
name: home
description: 部屋の Raspberry Pi で、エアコン・Hue 電球・シーリングライト・Brother プリンタを確認・操作し、スリープ中の Mac を起こす。「エアコンをつけて」「今の室温は?」「エアコンの自動調整は?」「電気を消して」「明るさ 30% に」「これを印刷して」「トナーの残りは?」、Mac が応答しないときに使う。
---

# home

実行場所: pi (raspi-zerow)。会話に `ssh_exec` (mcp.amas.dev のコネクタ) があれば host `iwd-homectl` でじかに呼ぶ。無ければ oci から ssh で入る (oci にいなければ `reach` スキルの表で oci に入ってから)。

部屋の Raspberry Pi「raspi-zerow」の中に、AI 専用の tailnet のノード `iwd-homectl` がある (鍵なし、Tailscale の身元で通る)。シェルは無く、許可されたコマンドを 1 回に 1 つだけ動かせる (Pi の構成は https://github.com/gw31415/dotfiles の pi/)。

## 呼び方

### コネクタの道具があるとき (claude.ai など)

`ssh_exec` を host `iwd-homectl` で呼ぶ。スレッドを分けたり、ほかの環境に入り直したりしない。

- エアコンをつけるだけのような 1 回の操作は、`ssh_exec` をじかに呼ぶ。Code Mode は使わない。
- 「全部消して」のように複数の機器を操作するときや、ほかのマシンの操作 (Mac のスリープなど) も一緒に頼まれたときは、Code Mode の execute 1 回にまとめ、`Promise.all` で並行に `codemode.tailnet_relay_ssh_exec({host: "iwd-homectl", command: "…"})` を呼ぶ。戻り値は `[{type: "text", text: "…"}]` の形なので `r[0].text` を読む。道具の読み込み方と、片方の形しか見えないときは `reach` スキル。

- `command` に下の表のコマンドをそのまま書く。`ssh -F ~/.ssh/config iwd-homectl aircon on --mode cool --temp 26` は、`ssh_exec` に `{"host": "iwd-homectl", "command": "aircon on --mode cool --temp 26"}`。
- 標準入力 (印刷する文書) は `stdin_base64` に base64 で渡す。
- 結果の最後の `[exit N]` が終了コード (その下のホスト鍵の行は気にしなくてよい)。

### コネクタの道具が無いとき

```sh
ssh -F ~/.ssh/config iwd-homectl <コマンド> [引数...]
ssh -F ~/.ssh/config iwd-homectl help          # 使えるコマンドの一覧と説明
```

- `~/.ssh/config` に `Host iwd-homectl` (raspi-zerow の中の AI 用ノード) があるホスト (OCI) で実行する。
- 引数はシェルと同じようにクォートで区切られるが、シェルは通らない。`|` `;` `$()` `>` は使えないので、組み合わせは呼ぶ側でする。入力は標準入力で渡せる。
- どのホストから呼べるか分からなければ、ユーザーに聞く。

## 呼び方の揺れ

ユーザーは機器をいろいろな言い方で呼ぶ。次のように読み替えてコマンドを選ぶ。

| コマンド | 機器 | ユーザーの言い方の例 |
|---|---|---|
| `aircon` | エアコン (エオリア) | エアコン、クーラー、冷房、暖房、空調、エアコンの温度、部屋の温度・室温 |
| `mainlight` | ニトリのシーリングライト (Tuya) | シーリング、シーリングライト、天井の電気・照明、メインの照明、部屋の電気、ニトリの照明、ネクト |
| `lamp` | 吊り下げの Hue 電球 | 吊り下げ、ペンダント、ペンダントライト、Hue、ランプ、電球、小さい方の照明 |
| `printer` | Brother のプリンタ | プリンタ、プリンター、印刷、トナー |
| `wake-mac` | Mac を起こす | Mac を起こして、画面をつけて |

- 表記の揺れも同じ機器として読む。ひらがな・カタカナ・漢字の違い (でんき・デンキ・電気、あかり・灯り・明かり)、長音の有無 (プリンタ・プリンター)、英語や略語 (AC、aircon、light、lamp、printer、Hue をひゅー・ヒューと書くなど)、音声入力の誤変換や打ち間違い (「えあこん」「エアコソ」「シーリンク」など) は、上の表のどれに当たるかを文脈で判断する。表に無い言い方でも、どの機器か明らかならそのコマンドを使い、決められないときだけ一言確かめる。
- 以前のコマンド名を言葉として使うこともある: 「hue」は `lamp`、「light」「ライト」は単独なら次の「電気」と同じく曖昧、「homectl」は家電全体のこと。
- 「電気」「照明」「明かり」だけで、どちらか分からないとき: 「全部消して」「電気を消して」のように部屋全体の話なら両方 (`mainlight` と `lamp`)。明るさや色温度の指定だけなら、色温度を変えられるのは `mainlight` なので、どちらのつもりか一言確かめる。
- 以前のコマンド名 (`homectl ac` / `homectl hue` / `homectl light`) は使えない。今の名前を使う。

## Mac を起こす

computer use の前に、スリープ中かもしれない Mac を起こす。Mac には raspi-zerow が USB キーボードとして挿してあり (中で wakepi が動く)、Shift を 1 回送る。

```sh
ssh -F ~/.ssh/config iwd-homectl wake-mac      # 成功すると wake-mac: sent
```

- 失敗したら (`ssh: …` や `failed to send key`)、Pi が Mac から外れているか Tailscale に出ていない。ユーザーに伝えて止める。何度も実行しない。
- 5 秒ほど待ってから computer use を始める。
- 画面は真っ暗になるが仕様。液晶とバックライトを消しているだけで、スクリーンショットは普通に撮れる。ユーザーがキーボードかトラックパッドに触れると戻る。
- Pi が疎通 OK の間は、スリープから起きても画面ロックはかからない。ロック画面に見えたら、まず起こして 1 回やり直す (`reach` スキルの「Mac が応答しないとき」)。それでもロック画面が残るなら Pi の疎通が切れているので、ユーザーにロック解除を頼む。
- Mac がすでに起きていて computer use が動くとき、Claude Code をその Mac 自体で動かしているときは起こさなくてよい。作業後も何もしなくてよい (Mac は自分でスリープする)。

### 画面を消す・ロックを外すのは Mac 側の常駐アプリ

上の 2 つ (起こすと画面が消える、疎通 OK の間はロックされない) は Pi ではなく、Mac の常駐アプリ `WakepiScreenlock.app` (メニューバーのアイコン ⏳/✅/⚠️) がしている。Pi は USB のもう 1 つの口 (ベンダー HID) で 5 秒ごとに疎通の状態 (OCI への `tailscale ping`) と起こした回数を Mac に送り、アプリがそれを見て決める。

- ソースは gw31415/wakepi (Pi のプログラム `wakepi` と mac/ のアプリ。Mac の ~/ghq/github.com/gw31415/wakepi)。家電の CLI は gw31415/homectl。
- Mac には dotfiles の config.macos.toml (tools の `github:gw31415/wakepi` と launchd agent `wakepi-screenlock`) で入る。Pi 側は pi/deploy.py。
- 様子がおかしいときは Mac で `tail ~/Library/Logs/wakepi-screenlock.log` (状態の移り変わり・画面を消した/戻した記録) と `ioreg -p IOUSB -l -w0 | grep 'wakepi keyboard'` (USB で見えているか) を見る。Pi を挿し直すと、キーボードになるまで約 35 秒、疎通 OK まで約 2 分かかる。

## エアコン (aircon)

| やりたいこと | コマンド |
|---|---|
| 状態を見る | `ssh -F ~/.ssh/config iwd-homectl aircon status` |
| つける | `ssh -F ~/.ssh/config iwd-homectl aircon on` (前回のモード・温度のまま) |
| モードや温度を決めてつける | `ssh -F ~/.ssh/config iwd-homectl aircon on --mode cool --temp 26` |
| 消す | `ssh -F ~/.ssh/config iwd-homectl aircon off` |
| 電源はそのまま変える | `ssh -F ~/.ssh/config iwd-homectl aircon set --temp 25` / `--mode heat` / `--fan auto` |

- `--mode`: `auto` `cool` `heat` `dry` `fan`
- `--temp`: 16–30 (℃、整数)
- `--fan`: `auto` または `1`–`8`

どのコマンドも、最後に操作後の状態を JSON で 1 行出す:

```json
{"ip": "192.168.x.x", "power": "on", "mode": "heat", "target_temp": 24, "fan": "auto", "room_temp": 25, "outdoor_temp": 12}
```

`room_temp` は室温、`outdoor_temp` は外気温。ユーザーにはこの JSON を貼らず、要点を文章で伝える。

### 自動制御 (dotops home)

エアコンは手で操作しなくても OCI の常駐 `dotops home` (dotfiles の automation/internal/home、unit は config.oci.toml の `home`) が 30 分ごとに見直している。天気予報 (外気温・西日) と時刻から部屋の下のほうの温度を予測し、それが目標になるよう設定温度や暖房・冷房を決める。在宅判定に合わせて、出かけたら消し、帰る前に要ればつける。在宅なら朝 6 時に照明をつける。

- 温度を変える前、室温の予測や自動調整の仕組みについて答える前、「自動制御は無い」と言う前に、rules.go の先頭のコメントを読む。会話の記録やこのスキルの表だけで判断しない。今日の見込みは OCI で `~/.local/libexec/dotfiles/dotops home plan`。
- 手で温度を変えると、それを新しい目標として覚える。値を変えたいときはマシンの `~/.config/home-presence/rules.json` に書く (repo には書かない)。

## 吊り下げの Hue 電球 (lamp)

| やりたいこと | コマンド |
|---|---|
| 状態を見る | `ssh -F ~/.ssh/config iwd-homectl lamp status` |
| つける / 消す | `ssh -F ~/.ssh/config iwd-homectl lamp on` / `ssh -F ~/.ssh/config iwd-homectl lamp off` |
| 明るさを決めてつける | `ssh -F ~/.ssh/config iwd-homectl lamp on --brightness 30` (1–100 %) |
| 電源はそのまま変える | `ssh -F ~/.ssh/config iwd-homectl lamp set --brightness 80` / `--ct 370` |
| 近くの電球を探す | `ssh -F ~/.ssh/config iwd-homectl lamp discover` |

- 名前を付けない (`ssh -F ~/.ssh/config iwd-homectl lamp off`) と設定にある電球すべて。1 つだけなら `ssh -F ~/.ssh/config iwd-homectl lamp off desk` のように名前を付ける。名前は `status` の `name` で分かる。
- `--ct` は色温度 (mired、153–500、小さいほど青白い)。白色だけの電球 (`ct` が null) では使えない。
- 電球ごとに 1 行 JSON を出す: `{"name": "desk", "power": "on", "brightness": 50, "ct": null, ...}`。
- 1 回 5–20 秒かかる。

## 注意

- ユーザーが頼んだ操作だけをする。頼まれていないのに電源を切ったり、モードを変えたりしない。
- 「暑い」「寒い」だけなら、まず `status` を見て、何をするか一言確認してから変える。
- `aircon: … から応答がない` や `エアコンが見つからない` が出たら、エアコンか Pi が LAN から外れている。ユーザーに伝えて止める。何度も実行しない。
- `Hue 電球 … が見つからない` が出たら、電球の電源 (壁スイッチ) が切れている可能性が高い。ユーザーに伝えて止める。
- `ssh: …` で失敗したら、Pi が Tailscale に出ていない。ユーザーに伝えて止める。
- `agent-gate: … は使えない` は、許可されていないコマンド。別の手段を探さず、ユーザーに伝える。

### Hue の BLE アドレスが変わる条件と検出

この環境の `lamp` は専用の電球 1 台。所有者の運用知見として、Pi の再構築後はアドレスが変わる前提で、復元した値をそのまま使わず毎回スキャンして照合する。同じ値が出ても再構築前のボンドが有効とは見なさず、`lamp status` が成功するまで確認する。再構築は検査の必須トリガーであり、再構築したときだけアドレスが変わるという意味ではない。

- Bluetooth LE の random static アドレス（random 型で先頭オクテットの上位 2 ビットが `11`）は、電球が通電している間は変わらず、電球を電源再投入したときに機器の実装次第で変わり得る。Pi の再起動や再イメージ化だけで電球側のアドレスが変わるという意味ではない。再構築では古い登録値が復元されたり、Pi 側のボンドが失われたりする。今回の新値は BlueZ が random 型と報告し、上位ビットも random static と一致した。旧値は復元設定の文字列しかなく、上位ビットは一致するがアドレス型は未確認。変更のきっかけや毎回変わるかも未確認。
- Resolvable Private Address（RPA、同じ上位ビットが `01`）は稼働中にも変わり得る別物。BlueZ ではペアリング後の identity address を参照し、スキャンで見えた一時アドレスの変化を登録値の変更として扱わない。
- **機械的な候補検出**：Pi 再構築からの復元直後は必ず、通常運用では登録済みアドレスでの「見つからない」時に、一度だけ `lamp discover` を実行し、JSON 配列の `address` を大文字に正規化して登録値と比較する。登録値が集合にあれば変更なし、空集合なら未検出、登録値がなく別アドレスが 1 件なら変更候補、複数なら曖昧。コネクタ経由なら終了コードやホスト鍵の付記を JSON 本体と分ける。SSH エラーや不正 JSON は「判定不能」で、空集合にはしない。
- `lamp discover` のアドレスと名称だけでは同じ個体と証明できない。1 件でも自動で書き換えず、既存ボンドで同一 identity を確認できる場合はその identity を使い、それ以外は下の個体確認と再ペアリングを行う。上の比較は診断手順であり、現行のサービスに自動再登録や常駐監視が実装されているわけではない。

参照: [Bluetooth Core Specification: Link Layer / Device Address](https://www.bluetooth.com/wp-content/uploads/Files/Specification/HTML/Core-62/out/en/low-energy-controller/link-layer-specification.html)、[BlueZ Device API: AddressType](https://github.com/bluez/bluez/blob/master/doc/org.bluez.Device.rst)

### Pi を再構築した後に Hue を復旧する

1. `lamp status` が **`Hue 電球 lamp (…) が見つからない`（終了コード 1）** を返したら、壁スイッチがオンの状態で `lamp discover` を実行する。0 台なら電源と Bluetooth の到達範囲を確認する。復元設定と同じアドレスが出るならアドレスは書き換えず、Pi 側のペアリング状態を確認する。
2. 復元設定と異なるアドレスが出たら、本人の確認か対象だけを消灯・再点灯したときの検出差で、目的の電球だと特定する。複数の候補から推測で選ばない。Hue アプリの「検出可能にする」を押して閉じた直後に、Pi の管理接続で `bluetoothctl --agent NoInputNoOutput` を開く。そこで `default-agent`、`scan on`、対象が表示されたら `pair <検出したアドレス>`、`info <検出したアドレス>` の順に実行する。 `Paired: yes` と `Bonded: yes` が揃うまで設定は変更しない。`AuthenticationFailed` の場合は検出可能にした直後に再試行する。既存のペアリングや電球の初期化は行わない。
3. アドレスが変わった場合だけ、Pi の `/home/agent/.config/homectl/homectl.json` の `hue.lights.lamp` をペアリング済みのアドレスに更新する。他の設定とファイルの所有者・権限は変えない。設定には秘密情報も含まれるので、ファイル全体や実機のアドレスを Git やチャットに貼らない。
4. `iwd-homectl` 経由の `lamp status` が終了コード 0 で `power` と `brightness` を返せば復旧完了。確認のためだけに電源や明るさを変えない。
5. `homectl-homekit@agent` は読み込んだ設定を保持する。アドレスを更新したときは、管理接続で `sudo systemctl restart homectl-homekit@agent` を実行し、`systemctl is-active homectl-homekit@agent` と起動ログで再読込を確認する。CLI の状態取得が成功しても、それだけではホームアプリの経路が復旧したことにはならない。再起動だけなら HomeKit のペアリング情報は削除しない。

## ニトリのシーリングライト (mainlight、Smart Life / Tuya)

Smart Life アプリ (Tuya) の照明を LAN 内で操作する。1 回 10–20 秒かかる。`Connection reset` などで失敗したら 1 回だけやり直し、それでも失敗したらユーザーに伝えて止める。

| やりたいこと | コマンド |
|---|---|
| 状態を見る | `ssh -F ~/.ssh/config iwd-homectl mainlight status` |
| つける / 消す | `ssh -F ~/.ssh/config iwd-homectl mainlight on` / `ssh -F ~/.ssh/config iwd-homectl mainlight off` |
| 明るさ・色を変える | `ssh -F ~/.ssh/config iwd-homectl mainlight set --brightness 60 --color-temp 30` (どちらも %、色温度は 0 が電球色) |

`照明の設定がない` と出たら、Pi の設定ファイルに照明の id と local_key がまだない。ユーザーに伝える。

## プリンタ (printer、Brother HL-L3230CDW、カラーレーザー、A4)

文書は **標準入力** で渡す (agent は Pi にファイルを置けない)。手元 (VPS) で PDF などを用意して流し込む。

| やりたいこと | コマンド |
|---|---|
| 状態・トナー・用紙 | `ssh -F ~/.ssh/config iwd-homectl printer status` |
| 印刷 | `ssh -F ~/.ssh/config iwd-homectl printer print --title 名前 < doc.pdf` |
| ページ数だけ確かめる | `ssh -F ~/.ssh/config iwd-homectl printer print --dry-run < doc.pdf` |
| 刷り終わるまで待つ | `... printer print --wait < doc.pdf` (失敗なら終了コード 1) |
| ジョブ | `... printer jobs` (`--all` で終わったものも) / `... printer job 12` / `... printer cancel 12` |

- `print` のオプション: `--sides one|long|short` (両面。long は長辺とじ)、`--color color|mono`、`--pages 1-3,5` (N は最後のページ)、`--copies 1-20`、`--type` (中身から当てられないとき: pdf png jpg gif bmp tiff svg html txt epub xps cbz)。何も付けなければ片面・カラー・1 部。
- 受け付けるのは PDF・画像・SVG・HTML・テキスト (UTF-8、日本語可)、32 MB まで。用紙は A4 だけ。画像と SVG は用紙いっぱいに、PDF は原寸 (大きければ縮める)、横長のページは回して縦に置く。HTML とテキストは A4 に流し込む (CSS は一部だけ効く)。見た目を決めたいものは手元で A4 の PDF にしてから送る。
- Pi Zero で 1 ページずつラスタにする (1 ページ数秒) ので、送り終えるまで少しかかる。`print` は送り終えたところで `{"job_id": 12, "state": "processing", "pages": 3, "sheets": 3, ...}` を出す。
- `status` の `supplies` はトナーの残り (%)、`low` は残りが少ない色、`state` が `stopped` や `reasons` に `media-empty` (紙切れ)・`media-jam` (紙詰まり)・`toner-empty` などがあれば、印刷できない理由。`alerts` はプリンタの表示 (「スリープ」などはふつう)。
- 紙とトナーを使うので、ユーザーが頼んだものだけを刷る。部数・両面・カラーの指定がなければ既定 (1 部・片面・カラー) で、10 枚を超えそうなら `--dry-run` で枚数を出して一言確かめてから。
- `プリンタ … が応答せず、LAN にも見つからない` はプリンタの電源か Wi-Fi。ユーザーに伝えて止める。何度も送らない (同じものが何枚も出る)。
