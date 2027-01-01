# event-hub

MCP Events (`io.modelcontextprotocol/events`) のハブ。出し手が `events_publish` で出したイベントを、
購読している受け手 (ChatGPT の dots など) の webhook へ、署名を付けてすぐに届ける。エージェントに頼む作業は、
イベントではなく共通の受付 (`tasks_*`、下の「作業の依頼」) に置き、段階・合格条件・上限・引き継ぎをハブが守る。

- 入口: `https://events.amas.dev/mcp` (mcp.amas.dev のポータル経由。Claude の定期タスク・Duet・Muse)
  と `https://events.amas.dev/chatgpt/mcp` (ChatGPT のコネクタ)。どちらも Cloudflare Access の self-hosted アプリ
  (managed OAuth) で守り、Worker は `Cf-Access-Jwt-Assertion` の JWT
  (発行元・期限・持ち主のメール・アプリの audience) を確かめる。
- 入口の道ごとにアプリを分けたので Access は `/.well-known/` を受け持たない。OAuth の発見用の文書
  (保護される資源の文書と Access の認可サーバーの文書の写し) は Worker が返す (`hub/discovery.ts`)。
- 状態は Durable Object 1 つの SQLite に置く。届けるのは Durable Object の alarm。
- 10 分ごとの cron で自己点検し、結果を KV (`HEALTH` の `health`) に置く。OCI のタイマーがそれを読み、
  異常を dotfiles の job-failure の issue にする。

## 分け方

| 場所 | 中身 |
| --- | --- |
| `hub/` | 汎用の本体。個人や環境に依存する値を持たない (ドメイン・メール・受け手は設定から受け取る) |
| `src/config.ts` | Ama の環境の設定: 種類、受け手 (portal・dots・glm・gpt)、上限、期限、受け口のホスト |
| `src/index.ts`, `cloudflare.config.ts` | Worker の組み立てと束縛 (events.amas.dev、OCI の受け手へつなぐ `OCI_TUNNEL`) |

秘密 (持ち主のメール、Access アプリの audience) はコードに書かず、Worker の secret に置く:
`ACCESS_OWNER_EMAIL`・`ACCESS_AUD_PORTAL`・`ACCESS_AUD_CHATGPT`。

## イベントの種類

| name | 出し手 | 中身 |
| --- | --- | --- |
| `design.instructions.updated` | portal | dots の設計の Doc が変わった (`docId`・`kind` fix/feedback・`revision`・`changedAt`) |
| `routine.run.finished` | portal | 定期タスクが 1 回終わった (`routine`・`result`・`finishedAt`) |
| `hub.canary` | ハブ / portal (ハブ宛て) | 試しの合図。遅れを測る。dots は 12/16 の計測の後は購読できない |
| `hub.alert.opened` / `hub.alert.closed` | ハブ | 自己点検の異常が出た / 直った |

data は種類ごとの payloadSchema に合うものだけを受け付け、自由文は持たせない (受け手への指示を運ばない)。

## 作業の依頼

エージェントに頼む作業は全部ここを通る。出し手 (ポータル) と担当 (GPT・GLM・dots・ほかの MCP クライアント) のどちらが
途中で切れても、状態はハブに残る。

```json
{"key": "blog-search-20270101", "title": "検索の空白を直す", "capability": "gpt",
 "body": "gw31415/blog で、全角の空白だけの検索が 500 になる。目的・対象・守ることを書く。",
 "checks": [{"id": "blank", "text": "全角の空白だけで検索しても 200 で、全件が出る"},
            {"id": "tests", "text": "既存のテストを変えずに npm test が通る"}],
 "verify": "other", "verifyCapability": "oci-git"}
```

### 流れ

依頼は、段階と、結果ごとの行き先の組 (流れ) に沿って進む。決めるのは頼まれたエージェントで、依頼した人に書き方を聞かない。
流れに無い結果は `unhandled transition` で断る (思わぬ結果を完了とみなさない)。

たいていはひな形で足りる。

| 用件 | 書き方 |
| --- | --- |
| 直す所が分かっている小さな作業、文章 | そのまま: 作る → 確かめる → 完了 |
| 原因や方法の分からない不具合 | `template: "investigate"`: 調べる → 作る → 確かめる |
| 見方が分かれる調査、比べて選ぶもの | `template: "compare"`: GPT と GLM が別々に調べる → 1 人が突き合わせる → 仕上げる → 確かめる |
| どんな見方が要るかも分からない難しいもの | `template: "team"`: 要る専門家 2〜4 人をその場で決める → 知らせ合いながら調べる → 突き合わせる (足りなければ呼び足す) → 仕上げる → 確かめる |
| 感想、1 問 1 答 | checks を付けない: 1 回で完了 |

確かめるのは `verify` で選ぶ: 出し手 (`submitter`、既定)・別の担当 (`other`)・なし (`none`)。

`flow` を自分で組むのは、ひな形では戻り先や担当を表せないときだけ。例: 事実の誤りは書き直し、口調だけなら手直しに戻す。
画面は GPT、翻訳は GLM と作る担当を分ける。調べる枝を 3 本以上にする。

| 段階の種類 (`kind`) | 誰が・何を | 書く行き先 (`next`) |
| --- | --- | --- |
| `investigate` | 担当。変更を残さず、findings を出す | `ready` |
| `work` | 担当。成果物を作り、受け持つ条件の証拠を出す | `ready` |
| `verify` | 作っていない別の担当が、条件を自分で確かめる | `passed`・`wrong` |
| `review` | 出し手が `tasks_verdict` で確かめる | `passed`・`wrong` |
| `parallel` | 枝を同時に調べさせる。枝は調べるだけで、互いの結果は見えない | `ready` (必ず `merge` へ) |
| `merge` | 担当 1 人が、全部の枝の結果を突き合わせる | `ready` |
| `recruit` | 担当 1 人が、要る専門家 (`experts`: id・role・do) を決める | `ready` (必ず、branches を書かない `parallel` へ) |

- `recruit` の次の `parallel` では、決めた専門家が枝になる。書いてある枝と違い、仲間の途中の記録 (`team`) が見え、`notes` で知らせ合える。
  専門家を呼び直すのは「前の段階に戻る」1 回に数える。
- investigate・work・merge・recruit には、自分で決めた結果 (`conflict` など) と行き先を足せる。`asking` に行くと出し手に聞く。
- `wrong:<条件>` は、違ったのがその条件だけのときの行き先。`stuck` は、段階の中で回数を使い切ったときの逃げ道 (無ければ failed)。
- 枝の `optional` は、失敗しても合流を待たせない。要る枝が終われなければ、残りの枝を止める。
- handoff・failed・timeout・interrupted・limited・expired は書かない。いつも同じ段階の次の担当に渡る。

登録のときに全部の道を調べ、悪ければ場所と直し方を全部返して断る (`hub/flow.ts` の check): 着けない段階、done に着けない輪、
行き先の無い結果、作った後に確かめないまま done に着く道、1 つの担当が自分の成果を確かめる形、合流しない枝。

途中で段階が足りないと分かったら、担当は `needs_input` と一緒に残りの流れの案 (`flow`) を出す。出し手が `tasks_answer` の
`acceptFlow: true` で認めると、同じ検査を通して差し替わる。記録と成果物は残り、確かめた印だけ取り直す。上限も使った分のまま。

### 途中の記録

担当は `tasks_renew` と `tasks_finish` で、条件ごとの証拠 (checks)・成果物 (artifacts の repo・branch・commit)・findings・
decisions・ruledOut・next を残す。会話や長いログは置かない。次の担当は `tasks_claim` の返事の progress・history・operations で
受け取り、続きから始める。合流の担当には、枝ごとの結果が progress.branches で渡る。作業した担当の証拠 (claimed) と、確かめた証拠 (verified) は分けて持つ。
足りない条件があるまま done を出すと missing が返り、終わりにならない。

### 止めどころ

値は `hub/caps.ts`。枝を分けても、時間と取得は依頼全体で数える。流れの側からは緩められない。
どれかに当たると failed になり、`data.stopped` に理由が入る (stuck の行き先があれば、attempts と repairs はそちらに進む)。記録と枝は残るので、条件を見直して新しい key で出し直せる。

| 上限 | 値 | stopped |
| --- | --- | --- |
| 満たした条件が増えない試行 | 続けて 3 回 | `attempts` |
| 前の段階に戻る (確認で違った、調べ直すなど) | `maxRepairs` (既定 2、0〜5) | `repairs` |
| 担当の作業時間の合計 | `minutes` (既定 360) | `minutes` |
| 取得の総数 | 20 回 | `claims` |
| 段階・枝の数 | 12・合わせて 4 本 | 登録で断る |

取得の期限は 5 分で、`tasks_renew` で延ばす。失敗した担当は 30 分、何も足さずに返した担当は 5 分、上限 (limit) で止まった担当は `resetAt` (最長 24 時間) まで、
その依頼を取れない。limit は試行の失敗に数えない。

### 二度すると困る操作

送信・公開・作成の直前に `tasks_operation` で `begin` し、`proceed: true` のときだけ行い、終わったら `done`。
途中で切れると `unknown` のまま残り、次の `begin` は `proceed: false` になる。外の状態を確かめて `done` か `absent` を記録する。
担当は requestId で、出し手は taskId で記録する。

### 道具

| 道具 | 誰が | すること |
| --- | --- | --- |
| `tasks_submit` | 出し手 | 登録。同じ key と内容なら同じ taskId を返す。内容が違えば断る |
| `tasks_status` | 出し手 | 段階・残りの条件・記録・履歴。`waitSeconds` (最長 25) で変わるまで待つ。いつまで待つかは呼ぶ側が決める |
| `tasks_verdict`・`tasks_answer` | 出し手 | review への判定、asking への答え |
| `tasks_troubles` | 出し手 | 直近 14 日でうまくいかなかった依頼の記録。受付の自動改善が使う |
| `tasks_cancel` | 出し手 | 取り消し。常駐の受け手には stop を送る。済んだ外部の操作は戻らない |
| `tasks_claim`・`tasks_renew`・`tasks_finish` | 担当 | 取得、延長と記録、終わり |
| `tasks_operation` | 両方 | 上の節 |
| `graph_read`・`graph_edit` | 出し手 | 下の「自律グラフ」 |

- 担当の身元は認証された入口の単位。同じ入口を共有する複数のクライアントは同じ担当として扱う。capabilities の申告は権限ではない。
- `spare` は急がない仕事。受け手の枠が余っているときだけ取られるので、待っている人のいる用件には使わない。
- `capability` は担当を絞る: `gpt`・`glm` はその受け手だけ、`oci-git` は OCI の Git で作業できるもの、既定は `general`。
  `capability` が `gpt` で `verify` が `other` なら、`verifyCapability` に別の担当が持つもの (`oci-git` など) を必ず書く。
- dots などの webhook の受け手は `tasks.available` を購読する。取れるものがある合図だけで、本文は載らない。取得は必ず `tasks_claim`。
- 依頼は 14 日 (`retentionDays`) で消える。

### OCI の受け手 (GPT・GLM・OpenAI の API)

`dev.mise.gpt-hub` (codex exec、127.0.0.1:8831)、`dev.mise.glm-hub` (pi と Z.AI、127.0.0.1:8830)、`dev.mise.openai-hub` (pi と OpenAI の API、127.0.0.1:8832)。コードは oci/glm-hub。
OpenAI の API は `spare` だけを取る。月の額 (`OPENAI_HUB_MONTHLY_USD`) は日割りのペースにだけ使い、止める上限は OpenAI の側の設定に任せる。
受け手は入口を持たない (Ama、12/16)。ハブが作業のあるあいだだけ、Tunnel `tailnet-relay` への Workers VPC の束縛 `OCI_TUNNEL` で
TCP をつなぎ、1 行 1 つの JSON でやり取りする (`hub/socket.ts` の先頭)。切れたら 2 秒・10 秒・30 秒・60 秒と間を置いてつなぎ直す。
作業があるのに 10 分つながらなければ警報 `socket.down:<受け手>`。つながり具合は `events_status` の `sockets`。

- モデルは open_repository で必要なリポジトリだけを開く。作業場所は依頼ごとに 1 つ (`~/work/<受け手>/<taskId>/`)、枝は
  `gpt|glm/<taskId の先頭 8 桁>` で、何回目の試行でも同じ。別の受け手が続けるときは artifacts のコミットから自分の枝を切る。
- 変更は受け手がコミットする。途中で止まったぶんは「途中: 」で始まる題で残す。commits・diffstat・artifacts は受け手が git から取る。
  push はしない。work のほかの段階は枝を作らず、終わったら変更を捨てる。
- モデルは道具 `save_progress` で条件の証拠と記録を残し、受け手が 20 秒ごとの ping と一緒に送る。
- 1 回の試行は 3 時間か依頼の残り時間の短いほうまで。ハブの stop、またはハブと 5 分つながらないときも止める。
  常駐が落ちたら、起きたときに変更を枝に残して `interrupted` を返す (その場では走らせ直さない)。
- GPT のコマンドは外のネットワークに届く (依存を入れるため、12/22)。範囲は oci/glm-hub/sandbox.ts: 書けるのは作業フォルダと /tmp だけ、
  ホームの鍵・ログイン・履歴は読めず、OCI のほかのポート・tailnet・Unix ソケットには届かない。GLM は pi の拡張 (guard.ts) で
  危ない shell と作業フォルダの外への書き込みを止める。これは誤りを減らす柵で、境界ではない。
- amas_search と amas_read で Amas MCP の参照操作だけを使える。GPT には recent_repositories (直近に push のあったリポジトリ) もある。
  認可情報は OCI の ~/.config/amas-hub/。oci/glm-hub で `node portal.ts check` により確認できる。
- 記録は `journalctl _SYSTEMD_USER_UNIT=dev.mise.gpt-hub.service` (`journalctl --user -u` では出ない)。控えは
  `~/.local/state/<受け手>/` に 30 日、GLM のセッションは同じ場所の `sessions/`。
- 依存の `@google/genai` は空き箱 (oci/glm-hub/stubs) に差し替えている。pi が Google のモデルにだけ使う部品で、その先の
  `gaxios`・`buffer-equal-constant-time`・`node-domexception` が mekiki に止められたため (`npm ls` は invalid と出すが障らない)。

### 実績と、条件の見直し

試行ごとに自動で記録し、`events_status` の `harnessEvaluation.rows` で直近 7 日と前の 7 日を agent・model・role・category ごとに比べる。
合否は、確かめる段階 (別の担当か出し手) の結果がそのまま入る。少数の例だけで適性を決めず、担当の選択には使わない。
`category` は集計だけに使う。省略すると題名の語句で分類する。

確かめ漏れや段階の不具合が実際に起きたら、`test/cases.json` にその場面を 1 件足してから直す。場面は「誰が何をしたか」と
「どこに着くべきか」だけで書き、途中の呼び方は決めない。どんな順でも守ること (確かめずに終わらない、自分で確かめない、
上限を越えない) は、乱数で動かす `test/invariants.test.ts` が見る。段階・上限を変えるときは、全部の場面で前より良くなるかを見る。

受付の決まりのせいで起きる失敗は、下の自律グラフが自分で直し、`../../oci/harness-release` が確かめてから main に入れる。

### 取得の追跡

`events_status` の `taskDeliveries` と `taskTrace` は同じ主体の直近各 40 件。時刻は Unix ms、14 日で消える。本文・回答・秘密は含めない。
`taskTrace` では空振り (outcome: empty) を同じ主体の最後の 1 件だけ数えて直近 40 件に収める。取りに来て空だったことは、その行の時刻で分かる。
taskCursor は取得した仕事の通知、triggerCursor は呼び出し元が申告した起動通知で別物。runId は呼び出し元の UUID で、未提供は null。
triggerDelivered は取得の時点で配信の成功記録があったかだけを示す。最新の通知から取得の成功を推定しない。

## 自律グラフ

頼まれるのを待たず、自分で仕事を決めて進める (Ama、2027-01-02)。元になる記録はグラフ 1 つで、指示文は持たない。Ama はときどき一言を足す。

- **グラフ**は、どの担当を用意し、それぞれが次に何を渡すかを決める。点と線は `hub/graph.ts`、はじめの点と上限は `src/config.ts` の `graph`。
- **ループ**は、仕事が終わるまで 1 つの担当を動かし続けること。点 1 つと自分に戻る線にあたり、点の中で回る。回すのは受け手のプログラム
  (`../../oci/glm-hub/work.ts`) で、合格の条件がそろうまで同じ場所と記録で続け、何も進まない回・回数 (`loop.turns`、既定 6)・時間で止める。
- 前の点への差し戻しは、渡し先が前の点というだけの普通の線。ループとは呼ばない。

点 (`kind`) は、`goal` 続ける目標、`signal` 気づき、`work` 仕事、`lesson` 学び、`steer` Ama の一言。`work` は自分に要るコンテキストだけを持つ:

| 持つもの | 意味 |
| --- | --- |
| `skills` | 読むスキルの名前。受け手が動かすときに本文を読む (写しは持たない)。`../../oci/glm-hub/skills` のものと、dotfiles の `<plugin>:<skill>` |
| `checks` | 合格の条件。点の中のループの終わり |
| `tools` | ふだんは渡さない道具。設定の点だけ |
| `loop` | 続け方 (回数・分数)。省ける |
| `template` | 点の中を段階に分ける形 (上の「流れ」)。省くと、作る → 別の担当が確かめる |
| `every` | 何度も進める点の間 |
| `program` | 担当の要らない点。書いた名前のプログラムが進める (`probe` 弱い所探し、`release` 確かめて main に入れる) |

線は 3 つ。`after` は前の点から受け取る物で、`pass` にその形を必ず書く。前の担当には渡す物として、次の担当には受け取った物として本文に入る。
`for` は何のため。`again` は、変わったらもう一度進める `every` の点 (直したら測り直す、など)。

歩くのは担当ではなくプログラム (`hub/walker.ts`)。進められる点を重い順に選び、線の先から要る物 (前の点の結果、近くの学び、次に渡す物) を集めて依頼にし、
受付に出し、終わり方を点に返す。受け手は GPT・GLM・OpenAI の API のどれでもよく、同時にいくつでも取れる (取り合いは受付が防ぐ)。
型どおりの判断はモデルを呼ばずに決める: 合流待ち、同時に進める数と 1 日の数、同じ仕事の重なり、同じ形での出し直し、
上限で止まった仕事を「調べてから直す」形に 1 度だけ移すこと、何も出ない点の間を倍に空けること。

次に何をするかを決めるのも普通の点 (`think`)。担当は近くを読んで点と線の案を出し、ハブが検査してから入れる。担当が変えられないもの:
目標と一言、設定の点、上限、合否の判定、受付の直しの条件。数の上限は `parallel`・`perDay`。出す依頼の capability は `spare` で、受け手は枠が余っているときだけ取る。

Ama の一言は `graph_edit` で `steer` の点に足すか、点の重さや線を直す。すぐに考え直しが始まる。Ama が決めるもの (聞いていることと、できあがってまだ取り込んでいない枝) は
`graph_read` の `forOwner`。全部を止めるのは `graph_edit {paused: true}`。

今も指示文が残るのは、決まった時刻の依頼 (`src/config.ts` の `schedules`) と、人が頼む 1 回の依頼の本文。どちらも用件そのもので、進め方はスキルの側にある。

## 届け方

- 1 件ずつ POST する (`{eventId, name, timestamp, data, cursor}`)。ヘッダは `webhook-id`・`webhook-timestamp`・
  `webhook-signature` (`v1,` + HMAC-SHA256)・`x-mcp-subscription-id`。ChatGPT (`profile: "openai"`) は
  `webhook-id` = `eventId`、それ以外は再送でも同じ `msg_` の id。
- 続けて来たときは、前に送ってから 5 秒たつまで待って、たまった分を続けて送る (ChatGPT は届いた件を自分で
  1 回の実行にまとめる)。1 通に詰めるのは仕様に無いのでしない。
- 上限は暴走したときだけ当たる量: dots は 10 件まで続けて、そのあと 1 分に 1 件、1 日 300 件 (警報は別に 50 件)。
- 失敗は 30 秒・2 分・10 分・1 時間・6 時間の間隔で再送。410 は購読を消し、413 はその件を飛ばす。
- 同じ Doc の同じ kind が 60 秒以内に重なったら、まだ届けていない古いほうを捨てる。
- 自分が出したイベントは自分に届けない。

## 定期実行

`src/config.ts` の `schedules` に書いた時刻 (JST) になると、ハブが共通の受付 (上の「作業の依頼」) に作業を 1 件出す。
Claude の定期タスクや OCI のタイマーは要らない。足す・変える・止めるときは `schedules` を直してデプロイする。

- `at` は "HH:MM"、`weekdays` は曜日 (0 が日曜、無ければ毎日)、`activeFrom`・`activeUntil` は出す期間。
- `task` は tasks_submit と同じ title・body (4000 文字まで)・capability・category。checks なども付けられる。取る受け手は capability で決まる。
- 1 日 1 回だけ出す。ハブが止まっていて遅れたときは 1 時間以内なら出し、それより遅れた回は飛ばす。
- 前の回がまだ進んでいれば (次の段階の担当待ちも) 今回は出さない。前の回を誰も取っていなければ、取り消して今回の分に替える。
- 次の時刻と最後に出した taskId は events_status の `schedules` で読み、結果は `source` の入口から tasks_status で読む。
- この repo は public なので、非公開の repo の名前や Doc の URL は書かず、受け手の側のファイルに置いて場所だけを書く。

## 自己点検 (警報)

ハブ自身宛ての `hub.canary` を 1 時間ごとに流し、署名の確認まで通るかを見るほか、次を異常とする:
alarm の停止、30 分を超える配信の失敗、1 時間を超える未配信、上限に当たった日、
一度できた dots の `design.instructions.updated` または `tasks.available` の購読が無くなったとき。

## 動かす

テスト (Node 22 以降、型を外して直接走らせる):

```sh
node --test test/*.test.ts
```

型の検査・ビルド・デプロイ (OCI で。Cloudflare のアカウントが 2 つあるので `CLOUDFLARE_ACCOUNT_ID` を付ける):

```sh
npm install
npm run typecheck
npm run build
CLOUDFLARE_ACCOUNT_ID=<アカウント> npm run deploy
```

受け手とつながっているあいだ Durable Object は眠らず、既定では古いコードのまま動き続ける。`npm run deploy` はすぐ入れ替える指定を付ける。
動いている版は `events_status` の `version` で分かる。

secret: 新しい Worker は secret が揃わないとデプロイできないので、初回と値を変えるときは
`KEY=値` の行を並べた一時ファイル (umask 077) を渡し、デプロイの後で消す。値はコマンド行に書かない。

```sh
CLOUDFLARE_ACCOUNT_ID=<アカウント> npm run deploy -- --secrets-file <一時ファイル>
```

Access のアプリ (Zero Trust → Access controls → Applications):

| アプリ | 道 | 使うところ |
| --- | --- | --- |
| Event Hub (portal) | `events.amas.dev/mcp` | ポータル (mcp.amas.dev) のコールバックだけ通す |
| Event Hub (ChatGPT) | `events.amas.dev/chatgpt/mcp` | `https://chatgpt.com/connector/oauth/*` だけ通す |

ポータルには upstream `event-hub` として足してある (Access の Event Hub MCP アプリ)。初回は
ダッシュボードの AI controls で `Event Hub` の「Re-authenticate server」を一度押す。

OCI の見張り: systemd の `dev.mise.event-hub-health-timer` が 15 分ごとに `dotops event-hub-health` を動かし、
KV の `health` を読む (automation/internal/hubhealth)。2 回続けて読めない、点検が 30 分止まっている、
問題があるときは dotfiles に issue「定期ジョブの失敗: event-hub / ハブの見張り」を開き、直れば閉じる。

## 使う

- Claude (ポータル経由) から: `events_publish` で出す、`events_recent` で出たイベントを読む、
  `events_status` で購読・警報・自己点検の時刻を読む。
- 作業を頼む: `tasks_submit` (上の「作業の依頼」)。
- ChatGPT から: コネクタに `https://events.amas.dev/chatgpt/mcp` を足すと、dots が種類を選んで購読できる。
