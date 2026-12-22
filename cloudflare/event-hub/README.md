# event-hub

MCP Events (`io.modelcontextprotocol/events`) のハブ。出し手が `events_publish` で出したイベントを、
購読している受け手 (ChatGPT の dots など) の webhook へ、署名を付けてすぐに届ける。OCI の GLM へは、ハブのほうから
Workers VPC の TCP でつないで届け、返事も同じ接続で受ける (下の「GLM への依頼」)。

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
| `src/config.ts` | Ama の環境の設定: 種類、受け手 (portal・dots・glm)、上限、期限、受け口のホスト |
| `src/index.ts`, `cloudflare.config.ts` | Worker の組み立てと束縛 (events.amas.dev、GLM へつなぐ `OCI_TUNNEL`) |

秘密 (持ち主のメール、Access アプリの audience) はコードに書かず、Worker の secret に置く:
`ACCESS_OWNER_EMAIL`・`ACCESS_AUD_PORTAL`・`ACCESS_AUD_CHATGPT`。

## イベントの種類

| name | 出し手 | 中身 |
| --- | --- | --- |
| `design.instructions.updated` | portal | dots の設計の Doc が変わった (`docId`・`kind` fix/feedback・`revision`・`changedAt`) |
| `routine.run.finished` | portal | 定期タスクが 1 回終わった (`routine`・`result`・`finishedAt`) |
| `dots.task.requested` | portal (dots 宛て) | dots への作業の依頼 (`title`・`body`・任意の `showInChat`、ハブが `requestId`・`requestedAt` を足す) |
| `dots.task.finished` | dots | 依頼の返事 (`requestId`・`result` done/failed・`summary`・任意の `repo`・`branch`・`pr`・`commit`・`tests` passed/failed/notRun・`finishedAt`) |
| `dots.task.cancelled` | ハブ (dots 宛て) | 届いた後の依頼の取り消し (`requestId`・`cancelledAt`)。`requests_cancel` でハブが出す |
| `glm.task.requested` | portal (glm 宛て) | GLM への作業の依頼 (`title`・`body`、ハブが `requestId`・`requestedAt` を足す) |
| `glm.task.finished` | glm | 依頼の返事 (`requestId`・`result` done/failed・任意の `reason` limit/timeout/error・`resetAt`・`summary`・`repo`・`branch`・受け手が git で数えた `commits`・`diffstat`・`finishedAt`) |
| `hub.canary` | ハブ / portal (ハブ宛て) | 試しの合図。遅れを測る。dots は 12/16 の計測の後は購読できない |
| `hub.alert.opened` / `hub.alert.closed` | ハブ | 自己点検の異常が出た / 直った |

data は種類ごとの payloadSchema に合うものだけを受け付け、自由文は持たせない (受け手への指示を運ばない)。

## dots への依頼

`dots.task.requested` は dots に作業を渡す種類。ポータル (Access の後ろ) の道具は信頼する前提なので、
承認も出し手の絞り込みも無く、ポータルの `events_publish` からそのまま届く (Ama、2026-12-16)。

```json
{"name": "dots.task.requested", "to": "dots", "data": {"title": "短い題", "body": "依頼の本文"}}
```

結果は `{requestId, eventId, cursor}`。その後は受付番号 `requestId` で下の「依頼の状態・結果・取り消し」の道具を使う。
dots は終わると `dots.task.finished` を同じ `requestId` で出す。
`showInChat: true` を付けたときだけ、dots は結果をチャットにも出す (dots への購読の文でそう頼む)。

## 依頼の状態・結果・取り消し

依頼の種類 (`request: true`) を出せる入口 (ポータル) には、受付番号で使う道具が 3 つある。種類の設定の `reply` (返事の種類) と
`cancel` (届いた後の取り消しの種類) で、どの依頼の種類にも使える。exec 系の道具と同じく「出す・状態を見る・結果を読む・止める」だけで、
範囲・環境・続きの依頼などは依頼の本文に書く。

| 道具 (ポータルでの名前) | 引数 | 返すもの |
| --- | --- | --- |
| `requests_status` (`event-hub_requests_status`) | `requestId`、任意の `waitSeconds` (0〜25) | `state` (waiting 届く前・working 届いた・done・failed・cancelled)、`requestedAt`・`deliveredAt`・`finishedAt`・`cancelledAt`・`lastNoticeAt`、`listening` (受け手が購読しているか) |
| `requests_result` (`event-hub_requests_result`) | `requestId` | `state` と、返事の data (`result`。まだ無ければ null) |
| `requests_cancel` (`event-hub_requests_cancel`) | `requestId` | `cancelled` と `note` |

- `waitSeconds` を付けると、状態が変わるかその秒数がたつまで待ってから返す。ハブの中で返事や配信を待つだけで、見回り (ポーリング) はしない。
  Code Mode の execute は 30 秒前後で切れるので最長 25 秒。終わるまで待つときは繰り返し呼ぶ。
- 「届いた」は webhook の受け手なら 2xx が返ったとき、GLM なら受け手が預かったとき。`waiting` のまま `listening: false` なら、受け手が購読していない。
- 取り消し: 届く前ならハブが届けるのをやめる (どの受け手でも)。dots に届いた後は `dots.task.cancelled` を dots に出す。止まるかは dots しだいで、
  ChatGPT の動いている実行は外から止められない。GLM は預かった後は止められないので断る。終わった依頼には何もしない。
- 出し手か管理の入口からしか読めない。受付番号は `events_publish` の結果の `requestId`。14 日 (`retentionDays`) で消える。

## GLM への依頼

`glm.task.requested` は OCI の GLM (Z.AI Coding Plan、pi を組み込んだ常駐) に作業を渡す種類。dots と同じく承認は無い。
GLM は大きな直しを一度で通せないので、依頼は小さく区切って出す。

```json
{"name": "glm.task.requested", "to": "glm", "data": {"title": "短い題", "body": "gw31415/dotfiles の変更を確認して"}}
```

GLM が open_repository を呼ぶと、受け手は `~/ghq/github.com/<repo>` に新しい枝 `glm/<requestId の頭>` の worktree を作って
そこで作業させる (自動 push なし)。最初は空の作業場所。
結果は受付番号で `requests_status`・`requests_result` (上の節) で読む。`summary` は GLM の言い分で、
`commits`・`diffstat` は受け手が git で数えた実際の変更。中身は枝 (`branch`) の diff で確かめる。pi のセッションの記録は
OCI の `~/.local/state/glm-hub/sessions/` に requestId の名前で残る。Z.AI の上限で止まったら `result: failed`・
`reason: limit`・`resetAt` (解ける時刻) が返り、やり直しはしない。受け手は oci/glm-hub (config.oci.toml の `glm-hub`)。
受け手の記録 (受けた・始めた・終えた) は OCI で `journalctl _SYSTEMD_USER_UNIT=dev.mise.glm-hub.service` で読む (`journalctl --user -u` では出ない)。
GLM の種類は dots には見せない。

届き方: GLM の受け手は入口を持たない (Ama、12/16)。ハブは GLM 宛ての依頼が出るとすぐ、Tunnel `tailnet-relay` への
Workers VPC の束縛 `OCI_TUNNEL` の `connect()` で OCI の `127.0.0.1:8830` に TCP でつなぎ、1 行 1 つの JSON で依頼を流す
(`hub/socket.ts` の先頭)。受け手は終えたその場で返事を同じ接続に流し、ハブがそれを `glm.task.finished` として出す。
接続は終わっていない依頼があるあいだだけ開いておき、受け手が 20 秒ごとに ping を送る。切れたら 2 秒・10 秒・30 秒・
60 秒と間を置いてつなぎ直し、受け手はハブが受け取るまで返事を送り直す (ハブは同じ requestId を二度は出さない)。
deploy などで Durable Object が作り直されても、60 秒ごとの alarm でつなぎ直す。依頼があるのに 10 分つながらなければ
警報 `socket.down:glm`、1 日終わらない依頼は捨てる。つながり具合は `events_status` の `sockets`。
受け手の依存の `@google/genai` は空き箱 (oci/glm-hub/stubs) に差し替えている。pi が Google のモデルにだけ使う部品で、
その先の `gaxios`・`buffer-equal-constant-time`・`node-domexception` が mekiki に止められたため。GLM だけなら読まれない
(`npm ls` はこの差し替えを invalid と出すが、`npm ci` と動きには障らない)。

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

`src/config.ts` の `schedules` に書いた時刻 (JST) になると、ハブが共通の受付 (上の「担当を指定しない依頼」) に作業を 1 件出す。
Claude の定期タスクや OCI のタイマーは要らない。足す・変える・止めるときは `schedules` を直してデプロイする。

- `at` は "HH:MM"、`weekdays` は曜日 (0 が日曜、無ければ毎日)、`activeFrom`・`activeUntil` は出す期間。
- `task` は tasks_submit と同じ title・body (4000 文字まで)・capability・category。取る受け手は capability で決まる。
- 1 日 1 回だけ出す。ハブが止まっていて遅れたときは 1 時間以内なら出し、それより遅れた回は飛ばす。
- 前の回がまだ作業中なら今回は出さない。前の回を誰も取っていなければ、取り消して今回の分に替える。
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

secret: 新しい Worker は secret が揃わないとデプロイできないので、初回と値を変えるときは
`KEY=値` の行を並べた一時ファイル (umask 077) を渡し、デプロイの後で消す。値はコマンド行に書かない。

```sh
CLOUDFLARE_ACCOUNT_ID=<アカウント> npx cf deploy --secrets-file <一時ファイル>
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
- GLM: ハブが OCI の `dev.mise.glm-hub` につないで依頼を渡し、返事を受ける (上の「GLM への依頼」)。
- ChatGPT から: コネクタに `https://events.amas.dev/chatgpt/mcp` を足すと、dots が種類を選んで購読できる。

## GPT への依頼

portal の events_publish に次を渡す。受付番号で requests_status と requests_result を読み、gpt.task.finished の summary を確認する。

```json
{"name":"gpt.task.requested","to":"gpt","data":{"title":"設計相談","body":"この設計の注意点を三つ挙げてください。"}}
```

OCI の dev.mise.gpt-hub が Tunnel 経由で 127.0.0.1:8831 で受け取り、既存の ChatGPT ログインで codex exec の既定モデルを使う。
GLM と同じキュー処理を使い、状態は ~/.local/state/gpt-hub に分ける。完了後の控えは30日間。1件ずつ実行し、3時間で打ち切る。
毎回独立。必要な文脈は本文に含める。題80文字、本文と回答は各4000文字まで。

GLM と GPT はどちらも title と body のみ。依頼文から作業先を抽出する処理はない。各モデルが必要に応じて open_repository を呼び、GitHub の作業先を選ぶ (GLM は一つ、GPT は何件でも)。
amas_search で Amas MCP のツール一覧とスキーマを取得し、amas_read で許可した参照操作を実行する。GLM は pi のカスタムツール、GPT は stdio MCP で同じ処理を使う。
OAuth の登録・認可情報は OCI の ~/.config/amas-hub/ に所有者専用で保管する。認可後は oci/glm-hub で node portal.ts check により確認できる。
GPT は専用 worktree 内で変更とテストを行い、受信側が変更を OCI の gpt/<受付番号の先頭8桁> にコミットする。自動 push はしない。
GPT のコマンドは外のネットワークに届く (依存を入れるため、12/22)。範囲は oci/glm-hub/sandbox.ts の権限で決める: 書けるのは作業フォルダと /tmp だけ、
ホームの鍵・ログイン・履歴は読めない、OCI のほかのポート・tailnet・Unix ソケットには届かない。GitHub のログインも読めないので push はできない。

```json
{"name":"gpt.task.requested","to":"gpt","data":{"title":"テスト修正","body":"gw31415/dotfiles で失敗するテストを修正し、再実行して。"}}
```

## 担当を指定しない依頼

発行できる入口から tasks_submit に key・title・body を渡す。同じ出し手・同じ key・同じ内容なら同じ taskId が返る。capability は既定 general。reviewOf に完了した taskId を渡すと、その担当は取得できない。出し手は tasks_status と tasks_cancel で追跡・受付停止できる。取消しは開始済みの外部操作を巻き戻さない。

空いた MCP クライアントは tasks_claim に capabilities（文字列の配列）を渡す。task が null なら該当なし。task.requestId を保持し、実行中は5分以内ごとに tasks_renew、最後に tasks_finish で requestId・result（done/failed）・summary を渡す。担当の身元は認証された入口単位。同じ入口を共有する複数クライアントはレビュー時に同一担当として扱う。能力の申告は権限の付与には使わない。

常駐の受け手には未取得の仕事があるときだけ offer を送る。本文を含まない。受け手は空きと能力に応じて pull を返し、取得成功時だけ tasks.claimed の本文を受け取る。ping の active に実行中の受付番号を載せて更新する。失効後の結果は採用しない。失敗した担当は30分間その案件の再取得を控え、最大3試行で終了する。処理自体は再実行され得るため、公開などの副作用は出し手が結果を検証して行う。従来の宛先付き依頼は独立して利用できる。

Webhook を使う受け手は tasks.available を購読できる。必要なら capability で絞り込む。通知は取得可能になった時点の合図だけで、届く頃には取得済みの場合もある。通知に本文や受付番号は載せない。実際の取得には必ず tasks_claim を使う。

## ハーネスの実績

共通キューの取得から試行ごとに自動記録する。追加の推論や定期ジョブは不要。
events_status の harnessEvaluation.rows を使う。管理入口では全員、それ以外では自分だけ見える。
agent は認証した接続先、model は pull または tasks_claim で申告された設定名（省略時 unknown、default は実モデル未特定）。
capability と role（work / review）ごとに終了時点で直近7日 last7d とその前7日 prior7d を比較する。
実行中と取り消しは対象外。再試行は元の失敗と別に数える。評価用の表に本文や回答は保存しない。

- attempts は done・failed・expired の合計。completionPct はそのうち done の割合。meanDoneSeconds は完了時の平均所要秒数。
- 発行元は検証後に tasks_grade({taskId,passed}) で完了した成果を一度だけ採点できる。自己採点不可。同じ結果の再送は冪等。
- graded 件のうち passed 件が合格。passPct は未採点なら null。競合解決案は別担当の明示した承認・却下で採点する。リリース成功率とは異なる。
- 収集開始前の試行や旧指名イベントは含まない。少数標本や異なる種類の仕事を単純比較しない。担当選択には使わない。

作業の種類 category は集計専用。tasks_submit で任意指定できる
（implementation, debugging, refactor, testing, rebase, review, design, research, operations, writing, other）。
省略時は reviewOf、次に題名の語句で分類する。分類できない場合と既存の記録は other。
実行時間は meanDoneSeconds から確認できる。少数の合格例だけで適性を決めない。
候補の絞り込み、通知、取得順には category も OpenUsage の残量も使わない。

### GPT だけが取る依頼

capability に `gpt` (GLM だけなら `glm`) を付けると、その受け手だけが取る。GPT には recent_repositories
(直近に push のあった Ama のリポジトリの一覧、非公開を含む) もあり、open_repository で何件でも開ける。変更は開いた
リポジトリごとに OCI の gpt/<受付番号の先頭8桁> にコミットし、複数のときは内訳を返事の先頭に付ける。push はしない。

### 取得の追跡
events_status の taskDeliveries と taskTrace は同じ主体の直近各40件。時刻は Unix ms。14日で削除する。
通知本文、タスクの内容、回答、秘密は記録に含めない。taskCursor は取得した仕事の通知、triggerCursor は呼び出し元が申告した起動通知で別物。
triggerDelivered はその主体への配信成功記録が取得時点で存在したかだけを示す。因果関係や実行IDの真正性は保証しない。
runId は呼び出し元の UUID で、ホストの実行履歴と照合する。未提供は null。時刻だけで断定しない。
claimId で empty と claimed を区別し、後者は requestId で finish の done、failed、rejected を追う。
completed や最新の通知から取得成功を推定しない。旧実行の追跡情報は遡って作らない。
