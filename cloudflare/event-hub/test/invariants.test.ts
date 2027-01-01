// どんな順で何が起きても守ること。場面 (cases.json) と違い、ここは仕組みの改善では変えない。
// 乱数で依頼を動かし、受付の言い分ではなく、試験の側で数えたものと比べる。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Board } from "../hub/board.ts";
import { clock, memorySql } from "./helpers.ts";

const checks = [{ id: "a", text: "a" }, { id: "b", text: "b" }];
const on = (next: Record<string, string>) => Object.entries(next).map(([k, to]) => ({ on: k, to }));
const PLANS: Record<string, unknown>[] = [
  { checks }, { checks, verify: "other" }, { checks, verify: "other", template: "investigate", maxRepairs: 0 }, { checks, verify: "other", maxRepairs: 5, minutes: 1440 },
  { checks, template: "compare", verify: "other", minutes: 60 }, { template: "compare" }, { checks, template: "team", verify: "other" },
  { checks, maxRepairs: 3, flow: { start: "look", stages: [
    { id: "look", kind: "parallel", branches: [{ id: "x" }, { id: "y" }, { id: "z", optional: true }], next: on({ ready: "join" }) },
    { id: "join", kind: "merge", next: on({ ready: "one", conflict: "look" }) },
    { id: "one", kind: "work", checks: ["a"], next: on({ ready: "two", again: "look" }) },
    { id: "two", kind: "work", checks: ["b"], next: on({ ready: "read" }) },
    { id: "read", kind: "verify", next: on({ passed: "own", wrong: "one", "wrong:b": "two" }) },
    { id: "own", kind: "review", checks: ["a"], next: on({ passed: "done", wrong: "one" }) }] } },
];
const AGENTS = ["p", "q", "r", "gpt", "glm"], MIN = 60_000;
// 自動改善の確かめ (oci/harness-release) は、案が合わせ込めないように毎回違う数を渡す。
const SEED = Number(process.env.SEED ?? 0);
const random = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };

/** honest は、確かめる担当が良いと言う割合、care は証拠を出し忘れない割合。作る担当はたいてい良いと言う。 */
function play(seed: number, plan: Record<string, unknown>, honest: number, care: number) {
  const r = random(seed), pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const time = clock(), sql = memorySql(), limit = Number(plan.minutes ?? 360) * MIN, repairs = Number(plan.maxRepairs ?? 2);
  let b = new Board(sql, time.now);
  const { taskId } = b.submit("user", { key: "k", title: "t", body: "b", ...plan });
  const held = new Map<string, { rid: string; kind: string; stage: string; until: number; outcomes?: string[] }>();
  const made = new Map<string, string>(); // 作る段階 → 最後に作った担当
  let seen = new Map<string, string>(); // 最後に作ってから、良いと確かめた条件 → 確かめた担当。受付の記録ではなく、渡した証拠から数える
  const saw = (given: { id: string; ok: boolean }[], by: string) => { for (const c of given) if (c.ok) seen.set(c.id, by); else seen.delete(c.id); };
  let claims = 0, returns = 0, recruits = 0;
  const evidence = (ids: string[], honest: number) => ids.filter(() => r() < care).map((id) => ({ id, ok: r() < honest, evidence: "e" }));
  const ids = (s?: { id: string }[]) => (s ?? []).map((c) => c.id);
  const grants = new Map<string, string[]>();
  for (let i = 0; i < 400; i++) {
    if (r() < 0.1) b = new Board(sql, time.now);
    const who = pick(AGENTS), h = held.get(who), roll = r();
    if (roll < 0.15) time.add(Math.floor(r() * 8) * MIN);
    else if (!h) {
      const g = b.claim(who, ["general", who]);
      if (g) {
        claims++;
        assert.ok(g.leaseUntil - time.now() <= 5 * MIN, "取得は 5 分まで");
        assert.ok([...held].every(([a, x]) => a === who || x.stage !== g.stage || x.until <= time.now()), "同じ段階を 2 人が持たない");
        if (g.kind === "verify") assert.ok(![...made.values()].includes(who), `${who} が自分の成果を確かめる`);
        held.set(who, { rid: g.requestId, kind: g.kind, stage: g.stage, until: g.leaseUntil, outcomes: g.outcomes });
        grants.set(who, ids(g.checks));
      }
    } else {
      const mine = grants.get(who)!, given = h.kind === "work" ? evidence(mine, 0.97) : h.kind === "verify" ? evidence(mine, honest) : [];
      if (roll < 0.35) { if (b.renew(who, { requestId: h.rid, checks: given }).renewed && h.kind === "verify") saw(given, who); continue; }
      held.delete(who);
      const result = roll < 0.85 ? "done" : pick(["failed", "handoff"]);
      const outcome = result === "done" && h.outcomes && r() < 0.4 ? pick(h.outcomes) : undefined;
      const out = b.finish(who, { requestId: h.rid, result, summary: "s", findings: "f", checks: given, ...(h.kind === "recruit" ? { experts: ["m", "n", "o"].map((id) => ({ id, role: id, do: id, ...(r() < 0.2 ? { optional: true } : {}) })) } : {}), ...(outcome ? { outcome, question: "q" } : {}) });
      if (h.kind === "verify" && (out.accepted || out.missing)) saw(given, who);
      if (!out.accepted) { if (out.missing) b.finish(who, { requestId: h.rid, result: "handoff", summary: "s" }); continue; }
      if (result !== "done") continue;
      if (h.kind === "recruit") recruits++;
      if (h.kind === "work") { made.set(h.stage, who); seen = new Map(); }
    }
    const s = b.status("user", taskId);
    if (s.state === "review") {
      const given = (s.checks ?? []).map((c) => ({ id: c.id, ok: r() < honest, evidence: "見た" })).filter((c) => s.stage !== "own" || c.id === "a");
      assert.equal(b.verdict("user", { taskId, checks: given }).accepted, true);
      saw(given, "user");
    } else if (s.state === "asking") b.answer("user", { taskId, answer: "a" });
    const now = b.status("user", taskId);
    returns = now.used.repairs!;
    assert.ok(claims <= 20, `取得 ${claims} 回`);
    assert.ok(returns <= repairs, `戻り ${returns} 回`);
    assert.ok((now.used.minutes! - 1) * MIN <= limit, `作業 ${now.used.minutes} 分`);
    assert.ok((now.running as unknown[] | undefined ?? []).length <= 4, "枝は 4 本まで");
    assert.ok(recruits <= repairs + 1, `専門家を呼んだのが ${recruits} 回`);
    if (now.state === "done" && plan.checks) for (const c of checks) {
      assert.ok(seen.has(c.id), `条件 ${c.id} を確かめずに done (${JSON.stringify(now.history!.map((x) => [x.stage, x.agent, x.outcome]))})`);
      assert.ok(seen.get(c.id) === "user" || ![...made.values()].includes(seen.get(c.id)!), "作った担当の確認で done");
    }
    if (["done", "failed"].includes(now.state)) {
      const end = JSON.stringify(now);
      for (const a of AGENTS) assert.equal(b.claim(a, ["general", a]), null, `終わった依頼を渡さない ${seed} ${JSON.stringify(now)}`);
      for (const [a, x] of held) assert.equal(b.finish(a, { requestId: x.rid, result: "done", summary: "late" }).accepted, false);
      time.add(40 * MIN);
      assert.equal(JSON.stringify(b.status("user", taskId)), end, "終わった依頼は変わらない");
      return now.state;
    }
  }
  return "running";
}

test("確かめずに終わらず、自分の成果を自分で確かめず、上限を越えず、終わったら変わらない", () => {
  const ends: Record<string, number> = {};
  PLANS.forEach((plan, i) => { for (let seed = 0; seed < 36; seed++) { const e = play(seed * 31 + i + SEED, plan, [0.98, 0.7, 0.3][seed % 3]!, [0.95, 0.6][seed % 2]!); ends[`${i} ${e}`] = (ends[`${i} ${e}`] ?? 0) + 1; } });
  // どの流れも、終わりまで行くことも、止まることもある (何も試していない試験にしない)。
  if (!SEED) PLANS.forEach((_, i) => { assert.ok(ends[`${i} done`]! > 1, `${i}: ${JSON.stringify(ends)}`); assert.ok(ends[`${i} failed`]! > 1, `${i}: ${JSON.stringify(ends)}`); assert.ok((ends[`${i} running`] ?? 0) < 12, JSON.stringify(ends)); });
});
