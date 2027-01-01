// 1 回の試行の控え。開いたリポジトリと、モデルが save_progress で残した途中の記録を <状態>/run/<受付番号>/ に置く。
// GPT の道具は別のプロセス (tools.ts) なので、ファイルで受け渡す。常駐が落ちても残る。
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { readJson, writeJson, type Notes } from "./lib.ts";
import type { Place } from "./place.ts";
import { checkExperts, type Expert } from "../../cloudflare/event-hub/hub/flow.ts";

/** question・outcome・flow・experts は終えるときに使う。 */
export type Saved = Notes & { question?: string; outcome?: string; flow?: unknown; experts?: Expert[] };
const fresh = (old: string[] = [], add: string[] = []) => [...new Set([...old, ...add])].slice(-20);

export class Run {
  readonly dir: string;
  constructor(stateDir: string, requestId: string) { this.dir = path.join(stateDir, "run", requestId); }
  async places(): Promise<Place[]> { return await readJson<Place[]>(path.join(this.dir, "places.json")) ?? []; }
  async addPlace(p: Place) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeJson(path.join(this.dir, "places.json"), [...(await this.places()).filter((x) => x.repo !== p.repo), p]);
  }
  async notes(): Promise<Saved | null> { return readJson<Saved>(path.join(this.dir, "notes.json")); }
  async meet(team: unknown) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeJson(path.join(this.dir, "team.json"), team);
  }
  /** 条件は id ごとに、ほかは足すか置き換える。依頼に無い条件は断る。known は recruit で指名できる担当。返事の team は仲間の今の記録。 */
  async save(add: Saved, checks: { id: string }[], outcomes: string[] = [], known?: string[]): Promise<{ saved: true; remaining: string[]; team?: unknown }> {
    if (add.experts !== undefined) {
      const bad = known ? checkExperts(add.experts, known) : ["専門家を決めるのは recruit の段階だけ"];
      if (bad.length) throw new Error(`何も保存していない。experts: ${bad.join(" / ")}`);
    }
    const unknown = (add.checks ?? []).filter((c) => !checks.some((k) => k.id === c.id)).map((c) => c.id);
    if (unknown.length) throw new Error(`何も保存していない。この依頼に無い条件: ${unknown.join(", ")} (使える id: ${checks.map((c) => c.id).join(", ") || "なし"})`);
    if (add.outcome !== undefined && add.outcome !== "ready" && !outcomes.includes(add.outcome)) throw new Error(`何も保存していない。選べる結果: ${outcomes.join(", ") || "ready だけ"}`);
    if (add.flow !== undefined && !add.question) throw new Error("何も保存していない。flow は、変えたい理由を question に書いて一緒に出す");
    const old = await this.notes() ?? {};
    const merged: Saved = {
      ...old, ...add,
      checks: [...(old.checks ?? []).filter((c) => !add.checks?.some((a) => a.id === c.id)), ...(add.checks ?? [])],
      decisions: fresh(old.decisions, add.decisions), ruledOut: fresh(old.ruledOut, add.ruledOut), notes: fresh(old.notes, add.notes),
    };
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeJson(path.join(this.dir, "notes.json"), merged);
    const team = await readJson<unknown>(path.join(this.dir, "team.json"));
    return { saved: true, ...(team ? { team } : {}), remaining: checks.filter((c) => !merged.checks!.some((m) => m.id === c.id && m.ok)).map((c) => c.id) };
  }
}
/** ハブに送る形 (空の欄は除き、件数と長さをハブの上限に合わせる)。 */
export function forHub({ question: _q, outcome: _o, flow: _f, experts: _e, ...n }: Saved): Notes {
  return {
    ...(n.checks?.length ? { checks: n.checks } : {}), ...(n.findings ? { findings: n.findings } : {}),
    ...(n.decisions?.length ? { decisions: n.decisions.slice(-10) } : {}), ...(n.ruledOut?.length ? { ruledOut: n.ruledOut.slice(-10) } : {}),
    ...(n.notes?.length ? { notes: n.notes.slice(-10) } : {}), ...(n.next ? { next: n.next } : {}),
  };
}
