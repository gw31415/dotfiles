# Pi Zero W を作り直す

Mac のターミナルで **`mise run pi:recover`**。初回は「1: SD から再構築」、書き込み後なら「2: 初期配備から再開」、配備済みなら「3: 配備済みの復元・照合」。中断時は同じコマンドから選び直せる。再開時に SD を消去したり書き直したりはしない。通常の構成更新は従来どおり `pi:apply`。

| 入口 | 開始位置 |
|---|---|
| `mise run pi:recover --dry-run` | 工程を表示。通信も書き込みもしない |
| `mise run pi:recover --disk /dev/diskN` | Mac の物理 SD 全体を退避。機器名と消去を本人が個別確認 |
| `mise run pi:recover --resume` | SD 作成状態を確認し、公開鍵の受け渡し・初回 LAN 接続・カーネル・配備から |
| `mise run pi:recover --post` | OCI から SSH 登録・復元・Hue・HomeKit。正常なものは残す |
| `mise run pi:recover --check` | OCI から照合と状態照会のみ。鍵更新、復元、ペアリング、再起動なし |

読み取り確認は Mac からも起動できる。出口ノードや鍵の期限だけが未確認なら終了コード 3、経路や復元に問題があれば非ゼロ。検収するのは起床キーボードの準備、管理 SSH、家電 6 コマンド、HomeKit サービス、Hue の実際の状態応答まで。Mac を起こしたり、照明を操作したりはしない。ホームアプリの画面上での操作成功は別の確認。

## 先に揃えるもの

- Mac と OCI の `~/.config/mise` を同じ版に揃える。Mac に Python 3.11 以上、mise、uvx、Go、make、署名済み Raspberry Pi Imager 2.x、`~/.ssh/id_ecdsa_sk.pub` と対応する Mac の鍵。wakepi と homectl は `~/ghq/github.com/gw31415/` の Git に [固定したコミット](recovery/bootstrap.py) が必要。ビルドはその内容の一時コピーで行い、作業中の変更や dist を使わない。
- 既存の Tailscale ログインを使う。OCI の Cloudflare Secrets Store に `pi_homectl_config` と `pi_homekit_state` の控えが必要。平常時、設定やペアリングを変更したら、正しい状態で `mise run pi:secrets-save` を行う。復旧時に控えを上書きしない。
- [公式 Imager](https://github.com/raspberrypi/rpi-imager) は Applications または `~/Library/Application Support/WakePi Recovery/` に置く。macOS の許可は必要な場合に本人が行い、臨時の許可は作業後に戻す。バックアップは同フォルダに本人のみ読める `.cdr` と照合用 `.sha256` で残す。秘密を含むので共有しない。

## 何を確認し、どこから再開するか

1. **SD**: ディスク番号だけで決めず、外付けの物理カード、バス、容量、媒体名、親ディスク、Apple ボリュームの有無を確認。IORegistry の IOMedia ID が取れない場合も中断。公式 Lite 32-bit の SHA-256、Imager の署名、ビルドと OCI 上の 2 つの控えが読めることを先に照合する。2.4 GHz WPA2 の SSID・パスフレーズは端末で入力。導出した PSK も秘密なのでカードを管理する。全量を別ファイルに保存し、元のカードをもう一度読み、サイズ・ハッシュが一致した場合だけ消去確認に進む。最後に媒体 ID、退避ファイルと照合記録の実体、双方の全量ハッシュを再照合し、退避側を開いたまま書く。Imager の別オープンとの間にわずかな時間差は残るので、退避開始から書き込み・検証完了まで抜かない。検証後、カードを Pi に移し、Mac とデータ対応 USB で接続する。

   **作成の途中で中断したら**: HDMI・画面なし共通で、書き込み前に Mac の保存先へ `pending-write.json` を保存し、Imager の検証成功後にだけ `pending-key.json` に切り替える。どちらも手で消さず `--resume` を選ぶ。前者のままなら今回の bootfs の初期設定との一致は調べるが、OS 全体の検証済みとはみなさない。起動せず、Imager がまだ動いていれば終了を待ち、同じコマンドの「1: SD から再構築」でやり直す。前の `.cdr` は残り、再作成にも別の全量退避と消去確認が必要。後者なら再作成不要で、公開鍵の照合から続行する。

2. **初回だけの LAN**: `raspi-zerow.local` は Tailscale SSH とは別の sshd。消去前に照合方法を選ぶ。HDMI 接続なら、ログイン不要の起動画面に表示された ED25519 の公開指紋（SHA256:…）を入力する。画面がなければ、初回だけ公開鍵を bootfs の今回の受け渡しファイルへ書き出して自動停止する。[公式の HALT 表示](https://www.raspberrypi.com/documentation/computers/configuration.html#led-warning-flash-codes)（長い点滅 0、短い点滅 10）を確認し、10 秒以上待ってから給電を外す。消灯や通信断だけでは判断せず、15 分以内に確認できなければ抜かずに停止。通電中に SD は取り出さない。停止した SD を Mac に戻して公開鍵を登録し、Pi へ差し戻す（SD の往復 1 回）。受け渡しファイル名は端末と Mac の保存先の `pending-key.json` に記録され、途中で止めても `--resume` が今回のカードだけを再照合する。秘密ホスト鍵は移動しない。照合できなければ停止。固定した OS・機種・ABI・カーネルにだけ対応するモジュールを作る。対応外なら別版に流用しない。再起動後は起動 ID と実際のモジュールを確認する。
3. **配備**: Pi 本体と `iwd-homectl` は別ノード。必要に応じて端末に表示された URL を本人が開く。旧登録・重複・名前の末尾に番号がある場合は [管理画面](https://login.tailscale.com/admin/machines) で対象を照合し、旧登録と区別する。旧登録の削除、ACL・認可期間の変更は行わない。本体の SSH は Tailscale SSH の check、家電経路は許可コマンドのみを通す別の入口。追加認証が切れた場合は承認後に再開。
4. **OCI からの復元**: [2 種類のホスト鍵を別々に照合](../config/tailnet-gate/README.md)。所属・ID・MagicDNS・IP・公開指紋の根拠が揃わなければ止める。Secrets Store から欠けた項目だけを agent として展開。HomeKit の初回起動よりペアリング状態の復元が先。壊れた既存データは上書きしない。
5. **Hue**: Pi を作り直したら保存済みの BLE アドレスが有効とはみなさない。同じ値でも BlueZ の Paired・Bonded と実際の状態応答が必要。必要時だけ Hue アプリで「検出可能にする」を押してアプリを閉じる。新アドレスの候補が一意の場合のみ照合を求める。候補ゼロ・複数では推測しない。既存ペアは自動解除しない。ペアリング成功後にだけ lamp の値を更新し、古い設定を持つ HomeKit を再起動する。
6. **継続運用**: 出口ノードの広告と管理側の承認は別。OCI からの出口ノードの可視性と家電用ノードの鍵期限を区別して表示する。必要なポリシー判断は本人に残す。状態が変わったら `--check` で再照合できる。

開発時は `sh tests/check.sh restore`。SD の選択・鍵・復元・BLE は合成データだけを使い、機器には接続しない。
