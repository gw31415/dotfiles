// ハブの設定の型。値 (ドメイン・受け手・上限など) は使う側の設定ファイルが渡し、
// hub/ の中には個人や環境に依存する値を置かない。
import type { JsonSchema } from "./schema.ts";

export interface EventType {
  name: string;
  description: string;
  /** 購読の絞り込み (events/list の inputSchema)。 */
  inputSchema: JsonSchema;
  /** 届ける data の型。additionalProperties: false で自由文を持たせない。 */
  payloadSchema: JsonSchema;
  /** 購読の引数のうち、data の同じ名前の値と一致したときだけ届けるもの。 */
  filterKeys?: string[];
  /** 同じキーの件が windowMs 以内に重なったら、まだ届けていない古いほうを捨てる。 */
  dedupe?: { windowMs: number; keys: string[] };
  /** 警報。受け手の上限とは別の枠で数える。 */
  alert?: boolean;
  /** 宛先 (to) の扱い。既定は optional。 */
  to?: "forbidden" | "optional" | "required";
  /**
   * 依頼の種類。届ける data にハブが requestId と requestedAt を足す (payloadSchema に書いておく。出し手は渡さない)。
   * 出した結果にも requestId が返るので、出し手は返事 (別の種類) をその id で探せる。
   */
  request?: boolean;
  /** 依頼の種類の返事の種類 (同じ requestId を持つ)。依頼の状態と結果の道具がこれで返事を探す。 */
  reply?: string;
  /**
   * 届けた後に取り消すときにハブが出す種類 (data は requestId と cancelledAt)。無ければ、届けた後の取り消しは断る。
   * 届ける前の取り消しはハブが届けるのをやめるだけなので、どの依頼の種類でもできる。
   */
  cancel?: string;
}

/** 受け手ごとの送る量の上限 (トークンバケツと 1 日の上限)。 */
export interface Limits {
  burst: number;
  refillPerMinute: number;
  perDay: number;
  alertsPerDay: number;
}

export interface Principal {
  /** 受け手・出し手の名前 (dots・portal など)。 */
  name: string;
  /** この受け手が入ってくる MCP の入口のパス。Access アプリをパスごとに分ける。socket の受け手には無い。 */
  path?: string;
  /** Access アプリの audience を入れた環境変数の名前 (値は Worker の変数か secret)。path と組。 */
  audienceEnv?: string;
  /** 受け手の作法の違い。openai は ChatGPT の説明に合わせる (webhook-id = eventId、-32015)。 */
  profile: "spec" | "openai";
  /** 購読できる種類 (name)。 */
  canRead: string[];
  /** events_publish で出せる種類と、付けてよい宛先。 */
  canPublish: { name: string; to?: string[] }[];
  /** events_status で全受け手の購読を読めるか (持ち主の管理用の入口)。 */
  admin?: boolean;
  /** webhook で届けるときの上限。無ければ上限なし。 */
  limits?: Limits;
  /**
   * 入口を持たず、ハブのほうから TCP でつなぎに行く受け手。宛先がこの受け手のイベント (依頼) を、同じ requestId の返事が
   * 来るまでその接続で送り、返事もその接続で受けて、この受け手を出し手として出す。
   * binding は Workers VPC (vpc_networks) の束縛の名前、address は "host:port"。
   */
  socket?: { binding: string; address: string };
}

/** 来るはずの合図。毎日 dueAt までに windowStart 以降の該当イベントが無ければ異常。 */
export interface Deadline {
  id: string;
  name: string;
  source: string;
  /** data の値の一致 (routine の名前など)。 */
  match?: Record<string, string>;
  /** "HH:MM" (timeZoneOffsetMinutes の時刻)。 */
  windowStart: string;
  dueAt: string;
  /** この日 (YYYY-MM-DD、同じ時刻帯) から見張る。 */
  activeFrom?: string;
}

/** 決まった時刻にハブが共通の受付へ出す作業。担当は空いた受け手が tasks_claim で取る。 */
export interface Schedule {
  id: string;
  /** 出し手にする受け手の名前。この入口から tasks_status で読める。 */
  source: string;
  /** "HH:MM" (timeZoneOffsetMinutes の時刻)。 */
  at: string;
  /** 出す曜日 (0 が日曜)。無ければ毎日。 */
  weekdays?: number[];
  /** 出す最初の日と最後の日 (YYYY-MM-DD、同じ時刻帯)。 */
  activeFrom?: string;
  activeUntil?: string;
  task: ScheduledTask;
  /**
   * task が done で終わったら続けて出す作業。本文の後ろに task の返事 (summary) を付け、4000 文字で切る。
   * 返事が skipWhen で始まるときは出さない。
   */
  then?: ScheduledTask & { skipWhen?: string };
}
export interface ScheduledTask { title: string; body: string; capability?: string; category?: string }

export interface HubConfig {
  serverInfo: { name: string; version: string };
  instructions?: string;
  /** Cloudflare Access のチームのドメイン (https://<team>.cloudflareaccess.com)。 */
  accessTeamDomain: string;
  /** 許す人のメールアドレスを入れた環境変数の名前 (secret)。 */
  ownerEmailEnv: string;
  eventTypes: EventType[];
  principals: Principal[];
  /** webhook の宛先として許すホスト。"*.example.com" で下のホストすべて。 */
  callbackHosts: string[];
  /** 日付の境目と期限の時刻帯 (分)。 */
  timeZoneOffsetMinutes: number;
  retentionDays: number;
  /** 同じ受け手に続けて来たとき、まとめて送るまで待つ時間。 */
  batchWindowMs: number;
  /** 再送の間隔 (ms)。使い切ったら最後の間隔で試し続ける。 */
  retryScheduleMs: number[];
  /** ttlMs が無いときと、許す最長の購読の長さ。 */
  defaultTtlMs: number;
  maxTtlMs: number;
  /** 確認の POST の結果を覚えておく長さ。 */
  verificationTtlMs: number;
  deadlines: Deadline[];
  /** 定期実行。無ければ何も出さない。 */
  schedules?: Schedule[];
  /** 一度できたら、消えたときに異常とする購読 (受け手と name の組)。 */
  expectedSubscriptions: { principal: string; name: string }[];
  /** 自己点検の目安。 */
  canaryIntervalMs: number;
  backlogAlertMs: number;
}
