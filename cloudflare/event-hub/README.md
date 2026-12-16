# event-hub

MCP Events (`io.modelcontextprotocol/events`) のハブ。出し手が `events_publish` で出したイベントを、
購読している受け手 (ChatGPT の dots など) の webhook へ、署名を付けてすぐに届ける。

- 入口: `https://events.amas.dev/mcp` (mcp.amas.dev のポータル経由。Claude の定期タスク・Duet・Muse)、
  `https://events.amas.dev/duet/mcp` (ポータルの別のサーバー。dots への依頼を出せる入口) と
  `https://events.amas.dev/chatgpt/mcp` (ChatGPT のコネクタ)。どれも Cloudflare Access の
  self-hosted アプリ (managed OAuth) で守り、Worker は `Cf-Access-Jwt-Assertion` の JWT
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
| `src/config.ts` | Ama の環境の設定: 種類、受け手 (portal・duet・dots)、上限、期限、受け口のホスト |
| `src/index.ts`, `cloudflare.config.ts` | Worker の組み立てと束縛 (events.amas.dev) |

秘密 (持ち主のメール、Access アプリの audience) はコードに書かず、Worker の secret に置く:
`ACCESS_OWNER_EMAIL`・`ACCESS_AUD_PORTAL`・`ACCESS_AUD_DUET`・`ACCESS_AUD_CHATGPT`・`ACCESS_AUD_APPROVE`。

## イベントの種類

| name | 出し手 | 中身 |
| --- | --- | --- |
| `design.instructions.updated` | portal | dots の設計の Doc が変わった (`docId`・`kind` fix/feedback・`revision`・`changedAt`) |
| `routine.run.finished` | portal | 定期タスクが 1 回終わった (`routine`・`result`・`finishedAt`) |
| `dots.task.requested` | duet (dots 宛て) | dots への作業の依頼 (`title`・`body`・任意の `showInChat`、ハブが `requestId`・`requestedAt` を足す) |
| `dots.task.finished` | dots | 依頼の返事 (`requestId`・`result` done/failed・`summary`・任意の `repo`・`branch`・`pr`・`finishedAt`) |
| `hub.canary` | ハブ / portal (ハブ宛て) | 試しの合図。遅れを測る。dots は 12/16 の計測の後は購読できない |
| `hub.alert.opened` / `hub.alert.closed` | ハブ | 自己点検の異常が出た / 直った |

data は種類ごとの payloadSchema に合うものだけを受け付け、自由文は持たせない (受け手への指示を運ばない)。

## dots への依頼

`dots.task.requested` は中身が dots への依頼文なので、出せる入口を `/duet/mcp` (受け手 `duet`) だけにした。
この入口はポータルの別のサーバー `event-hub-duet` で、ポータルのサーバーは利用者ごと・コネクタごとに承認が要るので、
Ama が承認した claude.ai の 2 つのコネクタ (「Amas mcp」「Amas MCP Codemode」) からしか呼べない。
ChatGPT・Muse などほかのポータルの道具はこのサーバーを持たず、`/mcp` の入口からは出せない。

残る危うさ: Ama の claude.ai で 2 つのコネクタを持つ会話や定期タスクなら、どれでも出せる
(読んだメールに仕込まれた指示に Claude が従ったときなど)。ほかの道具でこのサーバーを承認しない。

出し方 (`event-hub-duet` の `events_publish`):

```json
{"name": "dots.task.requested", "to": "dots", "data": {"title": "短い題", "body": "依頼の本文"}}
```

結果は `{requestId, eventId, cursor}`。dots は終わると `dots.task.finished` を同じ `requestId` で出すので、
`events_recent` (`{"name": "dots.task.finished"}`、次からは返った `cursor` を `after` に) で読む。
`showInChat: true` を付けたときだけ、dots は結果をチャットにも出す。

### 承認のページ (今は使っていない)

種類に `approval: true` を付けると、`events_publish` は `{held: true, requestId, approveUrl}` を返して承認待ちに置き、
Ama が `https://events.amas.dev/approve/` (Access のアプリ「Event Hub (承認)」、ブラウザでログイン、15 分、
クッキーは SameSite=Lax) で「承認して届ける」を押したときに届ける。却下か 24 時間で捨てる。出し手ごとに 10 件まで。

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

## 自己点検 (警報)

ハブ自身宛ての `hub.canary` を 1 時間ごとに流し、署名の確認まで通るかを見るほか、次を異常とする:
alarm の停止、30 分を超える配信の失敗、1 時間を超える未配信、上限に当たった日、
`dots-design-check` の `routine.run.finished` が 03:00-04:30 (JST) に来ない日 (12/17 から)、
一度できた dots の `design.instructions.updated` の購読が無くなったとき。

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
| Event Hub (Duet) | `events.amas.dev/duet/mcp` | 同じ。ポータルの upstream `event-hub-duet` |
| Event Hub (ChatGPT) | `events.amas.dev/chatgpt/mcp` | `https://chatgpt.com/connector/oauth/*` だけ通す |
| Event Hub (承認) | `events.amas.dev/approve` | ブラウザでのログイン (承認のページ) |

ポータルには upstream `event-hub` として足してある (Access の Event Hub MCP アプリ)。初回は
ダッシュボードの AI controls で `Event Hub` の「Re-authenticate server」を一度押す。

OCI の見張り: systemd の `dev.mise.event-hub-health-timer` が 15 分ごとに `dotops event-hub-health` を動かし、
KV の `health` を読む (automation/internal/hubhealth)。2 回続けて読めない、点検が 30 分止まっている、
問題があるときは dotfiles に issue「定期ジョブの失敗: event-hub / ハブの見張り」を開き、直れば閉じる。

## 使う

- Claude (ポータル経由) から: `events_publish` で出す、`events_recent` で出たイベントを読む、
  `events_status` で購読・警報・自己点検の時刻を読む。dots への依頼は `event-hub-duet` から。
- ChatGPT から: コネクタに `https://events.amas.dev/chatgpt/mcp` を足すと、dots が種類を選んで購読できる。
