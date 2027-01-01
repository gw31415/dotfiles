// 定期実行: 決まった時刻に共通の受付へ 1 件ずつ出す。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../hub/core.ts";
import { config } from "../src/config.ts";
import type { Schedule } from "../hub/types.ts";
import { fakeReceiver, makeHub, memorySql, testConfig } from "./helpers.ts";

const sched = (over: Partial<Schedule> = {}): Schedule => ({ id: "daily", source: "pub", at: "03:23", task: { title: "点検", body: "本文" }, ...over });
const jst = (s: string) => Date.parse(`${s}:00+09:00`);
test("schedule dates and weekdays are checked before computing alarms", () => {
  for (const invalid of [
    { activeFrom: "2027-02-29" }, { activeUntil: "2027-1-01" }, { activeFrom: "2027-13-01" },
    { activeFrom: "2027-01-02", activeUntil: "2027-01-01" },
    { weekdays: [-1] }, { weekdays: [7] }, { weekdays: [1.5] },
  ]) assert.throws(() => makeHub({ schedules: [sched(invalid)] }), /schedule daily:/);
  const { hub, clock } = makeHub({ schedules: [sched({ activeFrom: "2028-02-29", activeUntil: "2028-02-29" })] });
  clock.t = jst("2028-02-28T12:00");
  assert.equal(hub.status("pub", true).schedules[0]!.next, new Date(jst("2028-02-29T03:23")).toISOString());
});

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
  assert.throws(() => makeHub({ schedules: [sched({ task: { title: "点検", body: "長".repeat(4001) } })] }));
});

test("8 日以上先に始まる設定でも、初回の時刻が決まる", async () => {
  const { hub, clock } = makeHub({ schedules: [sched({ weekdays: [0], activeFrom: "2027-01-20" })] });
  clock.t = jst("2026-12-22T15:00");
  assert.equal(await hub.runDue(), jst("2027-01-24T03:23"));
});

test("受付が途中で落ちても、やり直しで 1 件だけ出る", async () => {
  const { hub, clock } = makeHub({ schedules: [sched()] });
  clock.t = jst("2026-12-23T03:23");
  const submit = hub.board.submit.bind(hub.board);
  hub.board.submit = () => { throw new Error("down"); };
  await assert.rejects(hub.runDue());
  assert.equal(state(hub).lastDay, null);
  hub.board.submit = submit;
  await hub.runDue();
  await hub.runDue();
  assert.ok(claim(hub));
  assert.equal(claim(hub), null);
});

test("前の作業が保存の期限で消えていても次を出し、読めないときは出さない", async () => {
  const { hub, clock } = makeHub({ schedules: [sched({ weekdays: [0] })] });
  clock.t = jst("2026-12-27T03:23");
  await hub.runDue();
  hub.board.prune(clock.t + 1);
  clock.t = jst("2027-01-03T03:23");
  const status = hub.board.status.bind(hub.board);
  hub.board.status = () => { throw new Error("disk I/O"); };
  await assert.rejects(hub.runDue(), /disk/);
  hub.board.status = status;
  assert.equal(claim(hub), null);
  await hub.runDue();
  assert.ok(claim(hub));
});

test("Ama の設定: Code Mode の見張りは水曜 14:47 に GPT だけが取る", async () => {
  let t = jst("2026-12-23T15:30");
  const own = config.schedules!.filter((s) => s.id === "mcp-code-mode");
  const hub = new Hub(memorySql(), { ...config, schedules: own }, { transport: fakeReceiver().transport, now: () => t });
  const next = () => hub.status("portal", true).schedules[0]!.next;
  assert.equal(next(), new Date(jst("2026-12-30T14:47")).toISOString());
  await hub.runDue();
  assert.equal(hub.board.claim("gpt", ["gpt"]), null);
  t = jst("2026-12-30T14:47");
  await hub.runDue();
  assert.equal(hub.board.claim("glm", ["general", "oci-git", "glm"]), null);
  assert.match(hub.board.claim("gpt", ["general", "oci-git", "gpt"])!.body, /mcp_usage_watch/);
  assert.equal(next(), new Date(jst("2027-01-06T14:47")).toISOString());
});

test("Ama の設定: 設計改善は GPT が毎日、1/9 からは日曜だけ", async () => {
  let t = jst("2026-12-22T15:00");
  const hub = new Hub(memorySql(), config, { transport: fakeReceiver().transport, now: () => t });
  const next = () => hub.status("portal", true).schedules.filter((s) => s.id.startsWith("design-check")).map((s) => s.next).filter((x): x is string => !!x).sort()[0];
  assert.equal(next(), new Date(jst("2026-12-23T03:23")).toISOString());
  t = jst("2026-12-23T03:23");
  await hub.runDue();
  assert.equal(hub.board.claim("glm", ["general", "oci-git", "glm"]), null);
  assert.equal(hub.board.claim("dots", ["chatgpt-tools", "general"]), null);
  assert.ok(!/https?:/.test(hub.board.claim("gpt", ["general", "oci-git", "gpt"])!.body));
  t = jst("2027-01-08T04:30");
  assert.equal(next(), new Date(jst("2027-01-10T03:23")).toISOString());
});

// 新しい失敗があった日だけ出す定期実行 (受付の自動改善)。本番の設定のまま、時計だけを進めて見る。
const daily = () => {
  const sql = memorySql(), time = { t: jst("2027-01-02T00:00") }, make = () => new Hub(sql, config, { transport: fakeReceiver().transport, now: () => time.t });
  let hub = make();
  const checks = [{ id: "ok", text: "動く" }], yes = [{ id: "ok", ok: true, evidence: "e" }], no = [{ id: "ok", ok: false, evidence: "落ちた" }];
  const mine = () => hub.status("portal", true).schedules.find((s) => s.id === "harness-improve")!;
  let n = 0;
  return {
    get hub() { return hub; },
    /** その日の 4:23 まで進めて、出た依頼の taskId を返す。出なければ null。 */
    async morning(day: string) {
      const before = mine().taskId;
      for (const at of ["03:23", "04:23"]) { time.t = jst(`${day}T${at}`); hub = make(); await hub.runDue(); }
      for (const id of ["design-check-daily", "design-check-weekly"]) { const t = hub.status("portal", true).schedules.find((s) => s.id === id)!.taskId; if (t) hub.board.cancel("portal", t); }
      const now = mine().taskId;
      return now === before ? null : now;
    },
    request(how: "fine" | "wrong" | "failed" | "interrupted", category = "operations") {
      const key = `r${n++}`, { taskId } = hub.board.submit("portal", { key, title: "t", body: "b", capability: key, category, checks, maxRepairs: 1 });
      const go = (result: string, reason?: string) => { const g = hub.board.claim("w", [key])!; hub.board.finish("w", { requestId: g.requestId, result, summary: "s", ...(reason ? { reason } : {}), ...(result === "done" ? { checks: yes } : {}) }); };
      if (how === "interrupted") go("failed", "interrupted");
      if (how === "failed") { for (const w of ["a", "b", "c"]) { const g = hub.board.claim(w, [key])!; hub.board.finish(w, { requestId: g.requestId, result: "failed", summary: "できない" }); } return taskId; }
      go("done");
      if (how === "wrong") { hub.board.verdict("portal", { taskId, checks: no }); go("done"); }
      hub.board.verdict("portal", { taskId, checks: yes });
      return taskId;
    },
    improve(taskId: string, result: "done" | "failed") {
      for (const w of ["gpt", "x", "y", "z", "u", "v"]) { const g = hub.board.claim(w, ["gpt"]); if (!g) break; hub.board.finish(w, { requestId: g.requestId, result, summary: "s", checks: config.schedules!.find((s) => s.id === "harness-improve")!.task.checks!.map((c) => ({ id: c.id, ok: true, evidence: "e" })) }); if (result === "done") break; }
      return hub.board.status("portal", taskId);
    },
  };
};
test("失敗の無い日・受付の外の中断だけの日・試しの失敗だけの日は、何も出さない", async () => {
  const w = daily();
  assert.equal(await w.morning("2027-01-02"), null);
  w.request("fine"); w.request("interrupted"); w.request("failed", "testing");
  assert.equal(await w.morning("2027-01-03"), null);
});
test("新しい失敗があれば 1 件だけ出し、同じ失敗では翌日出さない。また起きれば出す", async () => {
  const w = daily();
  const bad = [w.request("wrong"), w.request("failed")];
  assert.deepEqual(bad.map((id) => w.hub.board.status("portal", id).state), ["done", "failed"]);
  const first = await w.morning("2027-01-02");
  assert.ok(first);
  const list = w.hub.board.troubles.list();
  assert.deepEqual(list.map((t) => !!t.seen), [true, true]);
  // 改善そのものが直せずに終わっても、それを新しい失敗とは数えない。
  assert.equal(w.improve(first, "failed").state, "failed");
  assert.equal(await w.morning("2027-01-03"), null);
  assert.equal(await w.morning("2027-01-04"), null);
  w.request("wrong");
  const again = await w.morning("2027-01-05");
  assert.ok(again && again !== first);
});
test("前の改善が進んでいるあいだは出さず、その失敗は次の日に回す", async () => {
  const w = daily();
  w.request("wrong");
  const first = (await w.morning("2027-01-02"))!;
  assert.equal(w.improve(first, "done").stage, "verify"); // 別の担当の確認を待っている
  w.request("failed");
  assert.equal(await w.morning("2027-01-03"), null);
  assert.equal(w.hub.board.status("portal", first).state, "waiting");
  w.hub.board.cancel("portal", first);
  assert.ok(await w.morning("2027-01-04"));
});
test("まだ終わっていない依頼の失敗は、終わってから 1 度だけ数える", async () => {
  const w = daily(), b = () => w.hub.board, checks = [{ id: "ok", text: "t" }];
  const { taskId } = b().submit("portal", { key: "long", title: "t", body: "b", capability: "long", category: "operations", checks });
  const g = b().claim("w", ["long"])!;
  b().finish("w", { requestId: g.requestId, result: "done", summary: "s", checks: [{ id: "ok", ok: true, evidence: "e" }] });
  b().verdict("portal", { taskId, checks: [{ id: "ok", ok: false, evidence: "x" }] });
  assert.equal(await w.morning("2027-01-02"), null);
  b().cancel("portal", taskId);
  assert.ok(await w.morning("2027-01-03"));
});
