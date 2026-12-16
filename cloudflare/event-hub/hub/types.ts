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
  /**
   * 持ち主の承認が要る依頼 (request を含む)。出し手が出しても承認待ちに置き、持ち主が承認のページで承認したときに届ける。
   * 既定は無し。出せる身元を絞るだけで足りるときは使わない。
   */
  approval?: boolean;
}

/** 承認のページ (HubConfig.approval)。 */
export interface ApprovalConfig {
  /** ページの道 ("/approve/")。Access のアプリをこの道に置き、持ち主がブラウザで入る。 */
  path: string;
  /** その Access アプリの audience を入れた環境変数の名前。 */
  audienceEnv: string;
  /** ページの URL の頭 (https://<host>/approve/)。出し手に返す approveUrl になる。 */
  baseUrl: string;
  /** 承認されないまま捨てるまでの長さ。 */
  ttlMs: number;
  /** 出し手ごとの承認待ちの上限。 */
  maxPending: number;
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
  /** この受け手が入ってくる MCP の入口のパス。Access アプリをパスごとに分ける。 */
  path: string;
  /** Access アプリの audience を入れた環境変数の名前 (値は Worker の変数か secret)。 */
  audienceEnv: string;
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

export interface HubConfig {
  serverInfo: { name: string; version: string };
  instructions?: string;
  /** Cloudflare Access のチームのドメイン (https://<team>.cloudflareaccess.com)。 */
  accessTeamDomain: string;
  /** 許す人のメールアドレスを入れた環境変数の名前 (secret)。 */
  ownerEmailEnv: string;
  eventTypes: EventType[];
  principals: Principal[];
  /** approval の種類があるときに要る。 */
  approval?: ApprovalConfig;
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
  /** 一度できたら、消えたときに異常とする購読 (受け手と name の組)。 */
  expectedSubscriptions: { principal: string; name: string }[];
  /** 自己点検の目安。 */
  canaryIntervalMs: number;
  backlogAlertMs: number;
}
