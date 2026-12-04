---
name: home
description: ユーザーの部屋の Raspberry Pi (wakepi) で、エアコン (ECHONET Lite)・Hue 電球 (Bluetooth)・ニトリの照明 (Tuya)・プリンタ (Brother、IPP) を確認・操作し、computer use の前にスリープ中の Mac を起こす。「エアコンをつけて」「冷房 26 度に」「今の室温は?」「電気を消して」「明るさ 30% に」「これを印刷して」「トナーの残りは?」、Mac の画面操作を頼まれたが Mac が応答しないときなどに使う。
---

# home

部屋の Raspberry Pi「wakepi」には、AI 用のユーザー agent が SSH で入れる。シェルは無く、許可されたコマンドを 1 回に 1 つだけ動かせる (Pi の構成は https://github.com/gw31415/dotfiles の pi/)。

## 呼び方

```sh
ssh -F ~/.ssh/config wakepi <コマンド> [引数...]
ssh -F ~/.ssh/config wakepi help          # 使えるコマンドの一覧と説明
```

- `~/.ssh/config` に `Host wakepi` (agent ユーザーと専用の鍵) があるホスト (VPS) で実行する。そのホストのシェルが使えないとき (Claude.ai など) は、そこにつながる MCP (dev-session-mcp など) で実行する。dev-session-mcp なら **host-network** プロファイル (isolated では名前解決できない)。
- `-F ~/.ssh/config` は付ける。dev-session-mcp の中では /etc/ssh/ssh_config.d を読めず、付けないと ssh が止まる。
- 引数はシェルと同じようにクォートで区切られるが、シェルは通らない。`|` `;` `$()` `>` は使えないので、組み合わせは呼ぶ側でする。入力は標準入力で渡せる。
- どのホストから呼べるか分からなければ、ユーザーに聞く。

## Mac を起こす

computer use の前に、スリープ中かもしれない Mac を起こす。Mac には wakepi が USB キーボードとして挿してあり、Shift を 1 回送る。

```sh
ssh -F ~/.ssh/config wakepi wake-mac      # 成功すると wake-mac: sent
```

- 失敗したら (`ssh: …` や `failed to send key`)、Pi が Mac から外れているか Tailscale に出ていない。ユーザーに伝えて止める。何度も実行しない。
- 5 秒ほど待ってから computer use を始める。
- 画面は真っ暗になるが仕様。液晶とバックライトを消しているだけで、スクリーンショットは普通に撮れる。ユーザーがキーボードかトラックパッドに触れると戻る。
- Pi が疎通 OK の間は、スリープから起きても画面ロックはかからない。ロック画面が出ていたら Pi の疎通が切れていたということなので、ユーザーにロック解除を頼む。
- Mac がすでに起きていて computer use が動くとき、Claude Code をその Mac 自体で動かしているときは起こさなくてよい。作業後も何もしなくてよい (Mac は自分でスリープする)。

## エアコン

| やりたいこと | コマンド |
|---|---|
| 状態を見る | `ssh -F ~/.ssh/config wakepi homectl-ac status` |
| つける | `ssh -F ~/.ssh/config wakepi homectl-ac on` (前回のモード・温度のまま) |
| モードや温度を決めてつける | `ssh -F ~/.ssh/config wakepi homectl-ac on --mode cool --temp 26` |
| 消す | `ssh -F ~/.ssh/config wakepi homectl-ac off` |
| 電源はそのまま変える | `ssh -F ~/.ssh/config wakepi homectl-ac set --temp 25` / `--mode heat` / `--fan auto` |

- `--mode`: `auto` `cool` `heat` `dry` `fan`
- `--temp`: 16–30 (℃、整数)
- `--fan`: `auto` または `1`–`8`

どのコマンドも、最後に操作後の状態を JSON で 1 行出す:

```json
{"ip": "192.168.x.x", "power": "on", "mode": "heat", "target_temp": 24, "fan": "auto", "room_temp": 25, "outdoor_temp": 12}
```

`room_temp` は室温、`outdoor_temp` は外気温。ユーザーにはこの JSON を貼らず、要点を文章で伝える。

## Hue 電球

| やりたいこと | コマンド |
|---|---|
| 状態を見る | `ssh -F ~/.ssh/config wakepi homectl-hue status` |
| つける / 消す | `ssh -F ~/.ssh/config wakepi homectl-hue on` / `ssh -F ~/.ssh/config wakepi homectl-hue off` |
| 明るさを決めてつける | `ssh -F ~/.ssh/config wakepi homectl-hue on --brightness 30` (1–100 %) |
| 電源はそのまま変える | `ssh -F ~/.ssh/config wakepi homectl-hue set --brightness 80` / `--ct 370` |
| 近くの電球を探す | `ssh -F ~/.ssh/config wakepi homectl-hue discover` |

- 名前を付けない (`ssh -F ~/.ssh/config wakepi homectl-hue off`) と設定にある電球すべて。1 つだけなら `ssh -F ~/.ssh/config wakepi homectl-hue off desk` のように名前を付ける。名前は `status` の `name` で分かる。
- `--ct` は色温度 (mired、153–500、小さいほど青白い)。白色だけの電球 (`ct` が null) では使えない。
- 電球ごとに 1 行 JSON を出す: `{"name": "desk", "power": "on", "brightness": 50, "ct": null, ...}`。
- 1 回 5–20 秒かかる。

## 注意

- ユーザーが頼んだ操作だけをする。頼まれていないのに電源を切ったり、モードを変えたりしない。
- 「暑い」「寒い」だけなら、まず `status` を見て、何をするか一言確認してから変える。
- `homectl-ac: … から応答がない` や `エアコンが見つからない` が出たら、エアコンか Pi が LAN から外れている。ユーザーに伝えて止める。何度も実行しない。
- `Hue 電球 … が見つからない` が出たら、電球の電源 (壁スイッチ) が切れている可能性が高い。ユーザーに伝えて止める。
- `ssh: …` で失敗したら、Pi が Tailscale に出ていない。ユーザーに伝えて止める。
- `agent-gate: … は使えない` は、許可されていないコマンド。別の手段を探さず、ユーザーに伝える。

## ニトリの照明 (Smart Life / Tuya)

Smart Life アプリ (Tuya) の照明を LAN 内で操作する。1 回 10–20 秒かかる。`Connection reset` などで失敗したら 1 回だけやり直し、それでも失敗したらユーザーに伝えて止める。

| やりたいこと | コマンド |
|---|---|
| 状態を見る | `ssh -F ~/.ssh/config wakepi homectl-light status` |
| つける / 消す | `ssh -F ~/.ssh/config wakepi homectl-light on` / `ssh -F ~/.ssh/config wakepi homectl-light off` |
| 明るさ・色を変える | `ssh -F ~/.ssh/config wakepi homectl-light set --brightness 60 --color-temp 30` (どちらも %、色温度は 0 が電球色) |

`照明の設定がない` と出たら、Pi の設定ファイルに照明の id と local_key がまだない。ユーザーに伝える。

## プリンタ (Brother HL-L3230CDW、カラーレーザー、A4)

文書は **標準入力** で渡す (agent は Pi にファイルを置けない)。手元 (VPS) で PDF などを用意して流し込む。

| やりたいこと | コマンド |
|---|---|
| 状態・トナー・用紙 | `ssh -F ~/.ssh/config wakepi homectl-printer status` |
| 印刷 | `ssh -F ~/.ssh/config wakepi homectl-printer print --title 名前 < doc.pdf` |
| ページ数だけ確かめる | `ssh -F ~/.ssh/config wakepi homectl-printer print --dry-run < doc.pdf` |
| 刷り終わるまで待つ | `... homectl-printer print --wait < doc.pdf` (失敗なら終了コード 1) |
| ジョブ | `... homectl-printer jobs` (`--all` で終わったものも) / `... homectl-printer job 12` / `... homectl-printer cancel 12` |

- `print` のオプション: `--sides one|long|short` (両面。long は長辺とじ)、`--color color|mono`、`--pages 1-3,5` (N は最後のページ)、`--copies 1-20`、`--type` (中身から当てられないとき: pdf png jpg gif bmp tiff svg html txt epub xps cbz)。何も付けなければ片面・カラー・1 部。
- 受け付けるのは PDF・画像・SVG・HTML・テキスト (UTF-8、日本語可)、32 MB まで。用紙は A4 だけ。画像と SVG は用紙いっぱいに、PDF は原寸 (大きければ縮める)、横長のページは回して縦に置く。HTML とテキストは A4 に流し込む (CSS は一部だけ効く)。見た目を決めたいものは手元で A4 の PDF にしてから送る。
- Pi Zero で 1 ページずつラスタにする (1 ページ数秒) ので、送り終えるまで少しかかる。`print` は送り終えたところで `{"job_id": 12, "state": "processing", "pages": 3, "sheets": 3, ...}` を出す。
- dev-session-mcp では argv にリダイレクトを書けないので `sh -c 'ssh -F ~/.ssh/config wakepi homectl-printer print < /path/doc.pdf'` のようにする。
- `status` の `supplies` はトナーの残り (%)、`low` は残りが少ない色、`state` が `stopped` や `reasons` に `media-empty` (紙切れ)・`media-jam` (紙詰まり)・`toner-empty` などがあれば、印刷できない理由。`alerts` はプリンタの表示 (「スリープ」などはふつう)。
- 紙とトナーを使うので、ユーザーが頼んだものだけを刷る。部数・両面・カラーの指定がなければ既定 (1 部・片面・カラー) で、10 枚を超えそうなら `--dry-run` で枚数を出して一言確かめてから。
- `プリンタ … が応答せず、LAN にも見つからない` はプリンタの電源か Wi-Fi。ユーザーに伝えて止める。何度も送らない (同じものが何枚も出る)。
