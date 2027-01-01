// いま取れる capability。急がない仕事 (spare) は、契約の枠がこのままだと余る分だけで取り、Ama が使う分を残す。
// OpenAI の API (従量) は急がない仕事だけを取る。使える額の上限は OpenAI の側に任せ (Ama、2027-01-02)、当たったら休む。
// ここでは月の額を日割りのペースにだけ使う。月の初めに使い切って、残りの日に何もしなくなるのを防ぐため。
import fs from "node:fs/promises";
import path from "node:path";
import { readJson, writeJson, type Config, type Result } from "./lib.ts";

const STALE_MS = 45 * 60_000, REST_MS = 3_600_000;

interface Window { windowMinutes: number | null; remainingPct: number; resetAt: string | null }
export interface Usage { asOf: string; plans: { provider: string; windows: Window[] | null }[] }

/** 枠の残りが、戻るまでの時間の割合より 10 ポイント多い (使い切らないペース) か。5 時間の枠は、4 割残っていれば使う。 */
export function surplus(u: Usage | null, provider: string, now: number): boolean {
  const windows = u?.plans.find((p) => p.provider === provider)?.windows?.filter((w) => w.windowMinutes);
  if (!u || !windows?.length || now - Date.parse(u.asOf) > STALE_MS) return false;
  return windows.every((w) => {
    const left = w.resetAt ? Date.parse(w.resetAt) - now : NaN, span = w.windowMinutes! * 60_000;
    if (left <= 0) return true; // もう戻っている
    if (w.remainingPct < 15 || Number.isNaN(left)) return false;
    return w.remainingPct >= 100 * Math.min(1, left / span) + 10 || (span <= 6 * 3_600_000 && w.remainingPct >= 40);
  });
}

/** 今月の会話の記録 (pi の sessions) から使った額を読み、日割りより月の 1 割以上先に進んでいなければ true。 */
export async function paced(cfg: Config, now: number): Promise<boolean> {
  if (!cfg.monthlyUsd) return true;
  const d = new Date(now), from = Date.UTC(d.getUTCFullYear(), d.getUTCMonth()), to = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1), dir = path.join(cfg.stateDir, "sessions");
  let spent = 0;
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) if (name.startsWith(d.toISOString().slice(0, 7))) for (const line of (await fs.readFile(path.join(dir, name), "utf8")).split("\n")) {
    try { spent += (JSON.parse(line) as { message?: { usage?: { cost?: { total?: number } } } }).message?.usage?.cost?.total ?? 0; } catch { /* 書きかけの行 */ }
  }
  return spent < cfg.monthlyUsd * ((now - from) / (to - from) + 0.1);
}

const restFile = (cfg: Config) => path.join(cfg.stateDir, "rest.json");
/** 利用上限で止まったら、戻る時刻 (分からなければ 1 時間) まで急がない仕事を取らない。 */
export async function rest(cfg: Config, r: Result, now = Date.now()) {
  if (r.reason === "limit") await writeJson(restFile(cfg), { until: Math.max(now + REST_MS, Date.parse(r.resetAt ?? "") || 0) });
}
export async function offers(cfg: Config, base: string[], key: () => Promise<string | undefined>, now = Date.now()): Promise<string[]> {
  const own = cfg.target === "openai" ? [] : base;
  if (((await readJson<{ until: number }>(restFile(cfg)))?.until ?? 0) > now) return own;
  if (cfg.target === "openai") return await key() && await paced(cfg, now) ? ["spare"] : [];
  const usage = await readJson<Usage>(path.join(process.env.HOME ?? "", ".local/state/openusage/snapshot.json"));
  return surplus(usage, cfg.target === "gpt" ? "openai" : "zai", now) ? [...own, "spare"] : own;
}
