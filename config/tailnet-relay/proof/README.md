# Mac のスリープの仕組みの証明 (Lean 4)

`SleepGuard.lean` は、tailnet-relay の `rex_exec` と Mac の rex-dopa-monitor が組んだ仕組みについて、次の 2 つを証明する。標準ライブラリだけで、`sorry` は無い (使う公理は `propext`・`Quot.sound`・`Classical.choice` だけ)。

- `work_never_sleeps`: rex_exec で走らせた作業 (コマンドと、それが残した `&`・nohup のプロセス) が 1 つでも生きている間、Mac は寝ておらず、dopa が効いている。同時にいくつ走っていても成り立つ (端末の数は任意)。
- `request_detects_sleep`: リクエストが来たとき Mac が寝ていたら、結果は「起こしてから走った」か「何も走らせずにエラー」のどちらか。あわせて `runs_only_after_answer` (走らせるのは probe に答えた後だけ) と `wakes_only_when_silent` (起こすのは最初の probe に答えなかったときだけ)。
- `old_gate_leaks`: 確認を `SleepDisabled=1` だけで見ていた前の設計 (3f0fffc) では、作業中に寝る道筋があることを、具体的な手順を作って示す (monitor がほかの理由で持っている間にゲートを通り、monitor が自分の記録を知る前に手放す)。

## 確かめ方

Lean 4 (`lean-toolchain` の版) があれば、このフォルダで:

```sh
lean SleepGuard.lean   # 何も出ずに終われば全部通っている
```

`#print axioms SleepGuard.work_never_sleeps` を末尾に足すと、使った公理が出る。ツールチェーンは約 3 GB。OCI はディスクの空きが足りない (2026-12-09 で残り約 1.2 GB) ので入れていない。2026-12-09 の確認は Mac の一時フォルダに入れた Lean 4.36.0 で行い、終わってから消した。

## モデルと実装の対応

| モデル | 実装 |
|---|---|
| `Step.report` | `execScript` の最初の `printf '\033]7501;state=working:id=relay-<印>\007'`。Rex が記録を作る |
| `Step.observe` | rex-dopa-monitor の `on_event` (program_status_changed・removed・child_exited・block_closed・session_destroyed) と `reconcile` (鍵を握ったまま読む) |
| `Step.apply` | `Monitor.apply`: working の記録が 1 つでもあれば dopa を持つ (LINGER・claude- のセッションでも持つのは自由)。持っている間だけ id を ack ファイル `~/Library/Caches/rex-dopa-monitor/working` に書く |
| `Step.gate` / `gateFail` | `execScript` のゲート: ack ファイルに自分の id があり、1 行目の pid の monitor が生きているのを見てから走らせる。10 秒で見えなければ exit 125 |
| `Step.spawn` / `exitProc` | コマンドが `&`・nohup で子を残す / プロセスが終わる。`work` は同じプロセスグループか同じ端末のプロセスの数 (`left()` が `ps` で数える) |
| `Step.mainDone` / `finish` | コマンド本体が終わって marker を出す / 残りが 0 になって idle を出し exit する |
| `Step.sleep` / `wake` | dopa を持っていないときだけ寝られる / 起きる |
| `handle` | `wake.go` の `awaken` (probe = `rex whoami` 6 秒、wake = iwd-homectl の `wake-mac`、2 秒おきに 45 秒まで probe) |

`ensureAwake` を通らずに Mac の Rex へ届く道が relay の中に無いこと (rex・rex_exec・rex_file_read・rex_file_write の全部が最初に呼ぶ) は、証明ではなくコードを読んで確かめた。

## 証明の外に置いた前提 (ここが崩れると漏れる)

1. dopa を持っている間 (SleepDisabled=1)、macOS はアイドル・蓋閉じ・メニューからのスリープのどれもしない。電池切れ寸前や過熱での強制スリープ、電源断は別 (Mac は AC 給電)。
2. Rex は、記録を出した sh が生きている間は記録を持ち、知らせを記録ごとに順に出す。**Rex サーバーが落ちる・再起動する**と記録が消え、nohup で残ったプロセスだけが生き残ることがある。
3. **rex-dopa-monitor が生きている**。落ちると dopa は外れ、launchd が起こし直して読み直すまで (launchd の間隔しだいで数秒から 10 秒ほど) は持たない。ゲートは通る時点の monitor の生死しか見ない。
4. 作業のプロセスは、スクリプトのプロセスグループか端末に留まる。**`setsid`、二重 fork するデーモン、`launchctl`、`open`、`brew services`** で抜けたものは数えない。
5. 作業が残っている端末を**誰も閉じない** (`rex kill`、タブを閉じる)。閉じると記録は消え、nohup のプロセスは残る。
6. 寝ている Mac は 6 秒以内に `rex whoami` に答えない。答えた Mac は起きている。最後の probe から記録が出るまでの 1 秒足らずの間に寝た場合は、`rex new` が返らず呼び出しがエラーになる (気づけるが、起こし直しはしない)。

## この仕組みの範囲の外

- relay の `rex` 系以外の道具 (`http_request`・`tcp_check`・`ping`・`ssh_exec`) で Mac に届けるもの。寝ていれば失敗か時間切れのエラーになるが、起こさない。
- Mac をアドレスで指すリクエスト (`-wake` に書いたラベル `mac` だけを見る)。OCI から直接 `rex -S mac` を打つもの。
- Mac の上で直接動く作業: Claude デスクトップや Rex の外の Claude Code (アプリ自身の「作業中はスリープさせない」に任せる)、Ama が Rex の端末で手で走らせる長いコマンド (OSC 7501 を出すプログラムだけを見る)。
- 逆向き (寝られるのに起きている) は漏れとしては扱わない。claude- のセッションがある間とその後 5 分 (LINGER) は持ち続ける。
