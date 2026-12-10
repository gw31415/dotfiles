# Mac のスリープの仕組みの証明 (Lean 4)

`SleepGuard.lean` は、tailnet-relay の `rex_exec`、Mac の rex-dopa-monitor、Claude Code の hook (`files/claude-awake-hook.py`) が組んだ仕組みについて、次を証明する。標準ライブラリだけで、`sorry` は無い (使う公理は `propext`・`Quot.sound`・`Classical.choice` だけ)。

- `work_never_sleeps`: 印を出した作業 (rex_exec のコマンド、Claude Code のターン) と、それが残した `&`・nohup のプロセスが 1 つでも生きている間、Mac は寝ておらず、dopa が効いている。同時にいくつ走っていても成り立つ (端末・セッションの数は任意)。
- `proc_never_sleeps`: 印を出さないプロセス (Rex の端末で手で打ったコマンド、Claude Code の Bash が残したもの、Cowork の VM) が生きている間も、Mac は寝ておらず、dopa が効いているか、ユーザーの入力の直後でアイドルの時計が戻ったばかりかのどちらか。monitor の 2 秒おきの見回りが見つけるまでの隙は、入力 (人が打った) か、すでに見えている作業か、印のある作業から生まれたことで埋まる。
- `request_detects_sleep`: リクエストが来たとき Mac が寝ていたら、結果は「起こしてから走った」か「何も走らせずにエラー」のどちらか。あわせて `runs_only_after_answer` (走らせるのは probe に答えた後だけ) と `wakes_only_when_silent` (起こすのは最初の probe に答えなかったときだけ)。
- `old_gate_leaks`: 確認を `SleepDisabled=1` だけで見ていた前の設計 (3f0fffc) では、作業中に寝る道筋があることを、具体的な手順を作って示す。

## 確かめ方

Lean 4 (`lean-toolchain` の版) があれば、このフォルダで:

```sh
lean SleepGuard.lean   # 何も出ずに終われば全部通っている
```

何を作業と数えるかの実装は、dotfiles の根で `python3 files/rex_dopa_monitor_test.py` が確かめる (ps の出力を作って `work_processes` と transcript の読み方を試す)。

`#print axioms SleepGuard.work_never_sleeps` を末尾に足すと、使った公理が出る。ツールチェーンは約 3 GB。OCI はディスクの空きが足りない (2026-12-09 で残り約 1.2 GB) ので入れていない。2026-12-09 の確認は Mac の一時フォルダに入れた Lean 4.36.0 で行い、終わってから消した。

## モデルと実装の対応

| モデル | 実装 |
|---|---|
| `Step.report` | rex_exec: `execScript` の最初の `printf '\033]7501;state=working:id=relay-<印>\007'`。Claude Code: UserPromptSubmit の hook が `~/Library/Caches/rex-dopa-monitor/claude/<session>` に印を書く |
| `Step.event` | monitor が Rex の知らせ (`on_event`・`reconcile`) か Claude の印と transcript を読み、記録の有無を自分の見え方に移して、その場で dopa を決める (鍵を握ったまま 1 回で) |
| `Step.scan` | `proc_loop`: 2 秒おき (Claude の印が増えたら 0.1 秒以内) に `ps` を見て、作業のプロセスを `seen` にする。`work_processes` が数えるもの: Rex の端末で対話シェル以外が走っているもの、Claude の Bash のシェルの子孫、親が launchd になった自分の孤児、Cowork の VM |
| `Step.apply` / `expire` | `Monitor.apply`: 記録か見えている作業があるか、最後に見えてから 60 秒 (WORK_LINGER) 以内なら dopa を持つ。持っている間だけ id (Claude は `cc-<session>`) を ack ファイルに書く。手放すのは全部が見えた後だけ |
| `Step.gate` / `gateFail` | rex_exec と hook のゲート: ack ファイルに自分の id があり、1 行目の pid の monitor が生きているのを見てから進む。10 秒で見えなければ rex_exec は exit 125、hook は exit 2 でプロンプトを止める |
| `Step.spawn` / `exitProc` / `mainDone` / `finish` | 印のある作業が子を残す / プロセスが終わる / 本体が終わる / 残りが 0 になって印が消える (Claude は Stop hook の後の `stop_hook_summary`) |
| `Step.userStart` | 人が端末で打つ。キー入力は macOS のアイドルの時計を戻す |
| `Step.procSpawn` / `procExit` | 生きているプロセスか、走っている作業からプロセスが生まれる / 終わる。残ったジョブと claude の Bash の下が CPU を 30 分使わず固まったとみなされて数えられなくなるのも、作業の集合から抜けるので `procExit` (`drop_stale`) |
| `Step.inputExpire` | 入力からの時間が過ぎる (見えていないプロセスがあると過ぎない、と置く。2 秒 < 1 分) |
| `Step.sleep` / `wake` | dopa を持たず入力の直後でもないときだけ寝られる / 起きる |
| `handle` | `wake.go` の `awaken` (probe = `rex whoami` 6 秒、wake = iwd-homectl の `wake-mac`、2 秒おきに 45 秒まで probe) |

`ensureAwake` を通らずに Mac の Rex へ届く道が relay の中に無いこと (rex・rex_exec・rex_file_read・rex_file_write の全部が最初に呼ぶ) は、証明ではなくコードを読んで確かめた。

## 証明の外に置いた前提 (ここが崩れると漏れる)

1. dopa を持っている間 (SleepDisabled=1)、macOS はアイドル・蓋閉じ・メニューからのスリープのどれもしない。電池切れ寸前や過熱での強制スリープ、電源断は別 (Mac は AC 給電)。
2. 時間: 見回りの 2 秒は WORK_LINGER の 60 秒と macOS のアイドルスリープ (`pmset sleep 1` = 1 分) より十分短い。キー入力はアイドルの時計を戻す。
3. **rex-dopa-monitor が生きている**。落ちると dopa は外れ、launchd が起こし直すまでは持たない。hook とゲートは通る時点の monitor の生死しか見ない (落ちている間は Claude のプロンプトが止まるので気づける)。
4. Rex は記録を出した sh が生きている間は記録を持つ。**Rex サーバーが落ちる**と記録は消えるが、残ったプロセスは孤児として見回りが拾う。
5. 作業でないと置いたもの: 対話シェル (fish・zsh などで `-c` もスクリプトも無いもの)、`login`、`IGNORE` に書いた対話のプログラム (nvim・less・man・top・lazygit・hunk・claude など) 自身。**これらが入力なしで長い仕事をしても数えない**。その中からシェルを通して走らせたもの (nvim の `:make`・`:terminal`、Claude の Bash) は数える。
6. 固まったとみなしたもの: 残ったジョブ (親の終わったもの) と claude の Bash の下は、CPU を 30 分 (STALE_SECONDS) 使っていなければ何もしていないとみなす。CPU を使い直すと、印も入力もない所から作業が始まるのと同じで、次の見回り (2 秒) で数え直す。Rex の端末で手で動かしたものと Cowork の VM には当てない。
7. Claude デスクトップの Code のセッションも `~/.claude/settings.json` の hook を読む (transcript に entrypoint claude-desktop として同じ形で残ることから。デスクトップで実際に走らせての確認はまだ)。transcript の書式 (`stop_hook_summary`・`[Request interrupted by user`) は Claude Code の版が変わると崩れうる。
8. Cowork の VM のプロセス名は `com.apple.Virtualization.VirtualMachine` (実物はまだ見ていない)。
9. 寝ている Mac は 6 秒以内に `rex whoami` に答えない。

## まだ残る道 (この仕組みでは防がない)

- **`setsid`・二重 fork・`launchctl`・`open`・`brew services`** で端末とプロセスの木から抜け、親が launchd になっても自分のプロセスグループの先頭が生きているもの。
- 入力も印もない所から見回りの隙 (2 秒) に生まれて、その隙に終わるもの。
- `nohup sh -c 'sleep 3600; …'` のように、残ったジョブや claude の Bash が 30 分より長く CPU を使わずに時間を待つもの (30 分で数えなくなり、その間に寝ると待ちが延びる)。
- Claude デスクトップの remote-tools-device の呼び出し (アプリ自身の電源の扱いに任せる)。relay の `rex` 系以外の道具 (`http_request`・`ssh_exec` など) と、OCI から直接 `rex -S mac` を打つもの。
- 強制スリープ、電源断。

## 逆向き (寝られるのに起きている) の例

漏れとしては扱わない。git が開いたページャーが入力を待っている間、Claude の Stop hook が止めた後や許可待ちの間、claude- のセッションがある間とその後 5 分 (LINGER)。
