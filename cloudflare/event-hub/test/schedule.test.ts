// 定期実行: 決まった時刻に共通の受付へ 1 件ずつ出す。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../hub/core.ts";
import { config } from "../src/config.ts";
import type { Schedule } from "../hub/types.ts";
import { fakeReceiver, makeHub, memorySql, testConfig } from "./helpers.ts";

const sched = (over: Partial<Schedule> = {}): Schedule => ({ id: "daily", source: "pub", at: "03:23", task: { title: "点検", body: "本文" }, ...over });
const jst = (s: string) => Date.parse(`${s}:00+09:00`);
const claim = (hub: Hub) => hub.board.claim("reader", ["general"]);
const state = (hub: Hub) => hub.status("pub", true).schedules[0]!;

test("時刻に 1 件だけ出し、次の時刻を alarm に渡す", async () => {
  const { hub, clock } = makeHub({ schedules: [sched()] });
  clock.t = jst("2026-12-23T03:22");
  assert.equal(await hub.runDue(), jst("2026-12-23T03:23"));
  assert.equal(claim(hub), null);
  clock.t = jst("2026-12-23T03:23");
  assert.equal(await hub.runDue(), jst("2026-12-24T03:23"));
  await hub.runDue();
  const t = claim(hub)!;
  assert.equal(t.title, "点検");
  assert.equal(claim(hub), null);
  assert.equal(state(hub).taskId, t.taskId);
  assert.equal(hub.board.status("pub", t.taskId).state, "working");
});

test("足した日に過ぎた時刻の分は出さず、短い遅れは出す", async () => {
  const { hub, clock } = makeHub({ schedules: [sched()] });
  clock.t = jst("2026-12-22T15:00");
  assert.equal(await hub.runDue(), jst("2026-12-23T03:23"));
  assert.equal(claim(hub), null);
  clock.t = jst("2026-12-23T04:20");
  await hub.runDue();
  assert.ok(claim(hub));
});

test("作業中なら飛ばし、誰も取っていない前の回は取り消して替える", async () => {
  const { hub, clock } = makeHub({ schedules: [sched()] });
  clock.t = jst("2026-12-23T03:23");
  await hub.runDue();
  const first = state(hub).taskId!;
  clock.t = jst("2026-12-24T03:23");
  await hub.runDue();
  const second = state(hub).taskId!;
  assert.notEqual(second, first);
  assert.equal(hub.board.status("pub", first).state, "cancelled");
  clock.t = jst("2026-12-25T03:20");
  assert.equal(claim(hub)!.taskId, second);
  clock.t = jst("2026-12-25T03:23");
  assert.ok((await hub.runDue())! > clock.t);
  assert.equal(state(hub).taskId, second);
  assert.equal(state(hub).lastDay, "2026-12-25");
});

test("曜日と期間を守り、設定の本文が変わっても同じ日に出し直さない", async () => {
  const { hub, clock } = makeHub({ schedules: [sched({ weekdays: [0], activeFrom: "2027-01-09", activeUntil: "2027-01-10" })] });
  clock.t = jst("2027-01-09T03:23"); // 土曜
  assert.equal(await hub.runDue(), jst("2027-01-10T03:23"));
  clock.t = jst("2027-01-10T03:23");
  await hub.runDue();
  assert.ok(claim(hub));
  assert.equal(state(hub).next, null);

  const sql = memorySql(), now = () => jst("2026-12-23T03:30");
  const opts = { transport: fakeReceiver().transport, now };
  const a = new Hub(sql, testConfig({ schedules: [sched()] }), opts);
  await a.runDue();
  const b = new Hub(sql, testConfig({ schedules: [sched({ task: { title: "点検", body: "直した本文" } })] }), opts);
  await b.runDue();
  assert.equal(state(b).taskId, state(a).taskId);
});

test("誤った設定は起動で断る", () => {
  assert.throws(() => makeHub({ schedules: [sched({ at: "3:23" })] }));
  assert.throws(() => makeHub({ schedules: [sched({ source: "nobody" })] }));
  assert.throws(() => makeHub({ schedules: [sched(), sched()] }));
});

test("終わった作業の返事を then に付けて 1 回だけ出す。指摘なしと失敗では出さない", async () => {
  const then = { title: "直す", body: "結果:", capability: "fix", skipWhen: "なし" };
  for (const [result, summary, want] of [["done", "A を直す", "結果:\n\nA を直す"], ["done", "なし\n読んだ: a", null], ["failed", "A", null], ["done", "長".repeat(4000), "long"]] as const) {
    const { hub, clock } = makeHub({ schedules: [sched({ then })] });
    clock.t = jst("2026-12-23T03:23");
    await hub.runDue();
    const t = claim(hub)!;
    assert.equal(hub.board.claim("fixer", ["fix"]), null);
    hub.board.finish("reader", { requestId: t.requestId, result, summary });
    if (result === "done") assert.equal(hub.nextDue(), clock.t);
    assert.notEqual(await hub.runDue(), clock.t); // 空回りしない
    await hub.runDue();
    const next = hub.board.claim("fixer", ["fix"]);
    if (want === "long") assert.equal(next!.body.length, 4000);
    else assert.equal(next?.body ?? null, want);
    assert.equal(hub.board.claim("fixer2", ["fix"]), null);
  }
});

test("Ama の設定: 点検は GPT が毎日 (1/9 からは日曜だけ)、指摘があれば dots が直す", async () => {
  let t = jst("2026-12-22T15:00");
  const hub = new Hub(memorySql(), config, { transport: fakeReceiver().transport, now: () => t });
  const next = () => hub.status("portal", true).schedules.map((s) => s.next).filter((x): x is string => !!x).sort()[0];
  assert.equal(next(), new Date(jst("2026-12-23T03:23")).toISOString());
  t = jst("2026-12-23T03:23");
  await hub.runDue();
  assert.equal(hub.board.claim("glm", ["general", "oci-git", "glm"]), null);
  assert.equal(hub.board.claim("dots", ["chatgpt-tools"]), null);
  const check = hub.board.claim("gpt", ["general", "oci-git", "gpt"])!;
  hub.board.finish("gpt", { requestId: check.requestId, result: "done", summary: "指".repeat(2500) });
  await hub.runDue();
  const fix = hub.board.claim("dots", ["chatgpt-tools"])!;
  assert.ok(fix.body.endsWith("指".repeat(2500)));
  for (const b of [check.body, fix.body]) assert.ok(!/https?:/.test(b));
  t = jst("2027-01-08T04:30");
  assert.equal(next(), new Date(jst("2027-01-10T03:23")).toISOString());
});
