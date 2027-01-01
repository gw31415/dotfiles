// 自律グラフ (hub/walker.ts) と仕事のグラフ (hub/graph.ts)。誰も頼まないのに仕事が進み、上限と持ち主の一言が守られることを、時計だけ進めて見る。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../hub/core.ts";
import { config } from "../src/config.ts";
import type { GraphConfig } from "../hub/types.ts";
import { fakeReceiver, memorySql, testConfig } from "./helpers.ts";

const MIN = 60_000, yes = (ids: string[]) => ids.map((id) => ({ id, ok: true, evidence: "e" }));
const GRAPH: GraphConfig = {
  source: "pub", parallel: 2, perDay: 20, skills: ["basics"], areas: { harness: { skills: ["scene"], checks: [{ id: "scene", text: "s" }] } },
  nodes: [{ key: "harness", kind: "goal", weight: 6, title: "受付を良くする", body: "b" },
    { key: "think", kind: "work", fixed: true, title: "考える", body: "グラフを読む", for: ["harness"], skills: ["thinking"], tools: ["graph_edit"], every: { minutes: 10, max: 360 } }],
};
function setup(over: Partial<GraphConfig> = {}) {
  const sql = memorySql(), time = { t: Date.parse("2027-01-02T00:00:00Z") };
  const make = () => new Hub(sql, testConfig({ graph: { ...GRAPH, ...over } }), { transport: fakeReceiver().transport, now: () => time.t });
  let hub = make();
  const x = {
    get hub() { return hub; }, time,
    /** n 分進める。毎分 alarm が鳴り、Durable Object が作り直されることもある。 */
    async pass(n: number) { for (let i = 0; i < n; i++) { time.t += MIN; hub = make(); const due = hub.nextDue(); if (due !== null && due <= time.t) await hub.runDue(); } },
    claim: (who = "a", caps = ["spare"]) => hub.board.claim(who, caps),
    done(who: string, requestId: string, more: object = {}) { return hub.board.finish(who, { requestId, result: "done", summary: "s", findings: "f", ...more }); },
    work: (key: string, more: object = {}) => ({ key, kind: "work", title: key, body: "b", for: ["harness"], checks: [{ id: "ok", text: "t" }], ...more }) as never,
    state: (key: string) => hub.walker.graph.get(key)!.state,
    map: () => hub.walker.read({}) as any,
    /** 考える段階を 1 回済ませる。 */
    think(add: unknown[] = [], set: unknown[] = []) {
      const t = x.claim("a")!;
      assert.equal(t.title, "考える");
      if (add.length || set.length) hub.walker.edit({ by: "agent", add: add as never, set: set as never });
      x.done("a", t.requestId);
    },
  };
  return x;
}

test("頼まれなくても、考えて、仕事を出し、別の担当が確かめ、終わったらまた考える", async () => {
  const x = setup();
  await x.pass(5);
  x.think([x.work("one", { weight: 3 }), x.work("two", { weight: 9 }), x.work("three", { after: [{ key: "two", pass: "場所" }] })]);
  await x.pass(1);
  assert.deepEqual([x.state("one"), x.state("two"), x.state("three")], ["running", "running", "open"]);
  const g = x.claim("a")!;
  assert.equal(g.title, "two"); // 重いほうから
  assert.match(g.body, /^b\n\n何のため:\n- 受付を良くする\n\n終わったら次に渡す物 .*\n- three へ: 場所$/);
  assert.deepEqual([g.skills, g.tools], [["basics"], undefined]);
  x.done("a", g.requestId, { checks: yes(["ok"]), artifacts: [{ repo: "o/r", commit: "abcdef1" }] });
  assert.equal(x.claim("a")!.title, "one"); // 自分の成果の確認は来ない
  const v = x.claim("b")!;
  assert.equal(v.kind, "verify");
  x.done("b", v.requestId, { checks: yes(["ok"]) });
  await x.pass(1);
  assert.deepEqual([x.state("two"), x.state("three")], ["done", "running"]);
  assert.deepEqual(x.map().forOwner.map((n: any) => [n.key, n.artifacts.length]), [["two", 1]]); // できた枝は、持ち主が決めるものに出る
  x.hub.walker.edit({ set: [{ key: "two", state: "used" }, { key: "three", state: "dropped" }, { key: "one", state: "dropped" }] });
  assert.deepEqual([x.map().forOwner, x.map().recurring.map((n: any) => n.key)], [[], ["think"]]);
  assert.equal(x.claim("b"), null); // 止めた仕事は担当に渡らない
  await x.pass(12);
  assert.equal(x.claim("b")!.title, "考える");
});

test("急がない仕事は、余りがあると言った担当だけが取り、購読している担当を起こさない", async () => {
  const x = setup();
  await x.pass(5);
  assert.equal(x.claim("a", ["general", "oci-git", "gpt"]), null);
  assert.ok(x.claim("a", ["spare"]));
});

test("持ち主の一言が来たら、間をあけずに考え直す", async () => {
  const x = setup();
  await x.pass(5);
  x.think();
  await x.pass(8);
  assert.equal(x.claim("a"), null);
  x.hub.walker.edit({ add: [{ key: "ama-speed", kind: "steer", title: "速さを先に" }] as never });
  await x.pass(1);
  assert.equal(x.claim("a")!.title, "考える");
  assert.equal(x.map().steers[0].title, "速さを先に");
});

test("することが無い回が続くほど、考える間をあける", async () => {
  const x = setup();
  const at: number[] = [];
  for (let i = 0; i < 14 * 60; i += 5) { await x.pass(5); const t = x.claim("a"); if (t) { at.push(i); x.done("a", t.requestId); } }
  assert.ok(at.length <= 4, `14 時間に ${at.length} 回`);
  assert.ok(at.length >= 2);
});

test("同時に進める数と 1 日の数を越えず、止めている間は新しく出さない", async () => {
  const x = setup({ perDay: 4 });
  await x.pass(5);
  x.think(["a", "b", "c", "d", "e"].map((k) => x.work(`w-${k}`)));
  await x.pass(3);
  assert.equal(x.map().running.length, 2);
  for (const n of x.map().running) x.hub.walker.edit({ set: [{ key: n.key, state: "dropped" }] });
  x.hub.walker.edit({ paused: true });
  await x.pass(5);
  assert.equal(x.map().running.length, 0);
  x.hub.walker.edit({ paused: false });
  await x.pass(5);
  assert.deepEqual([x.map().graph.today, x.map().running.length], [4, 1]); // 考えた 1 件と仕事 3 件で、この日は終わり
  await x.pass(24 * 60);
  assert.equal(x.map().running.length, 2);
});

test("終われなかった仕事は勝手に出し直さず、次に考えるときの材料になる", async () => {
  const x = setup();
  await x.pass(5);
  x.think([x.work("hard", { template: "investigate" })]);
  await x.pass(1);
  for (const who of ["a", "b", "c"]) { const g = x.claim(who)!; x.hub.board.finish(who, { requestId: g.requestId, result: "failed", summary: "前提が違う" }); }
  await x.pass(1);
  assert.deepEqual([x.state("hard"), x.map().ended[0].stopped], ["failed", "attempts"]);
  await x.pass(20);
  x.think([x.work("hard", { body: "分けて調べる", template: "team" })]); // 考えて形を変えたら、また出せる
  await x.pass(1);
  assert.equal(x.claim("c")!.kind, "recruit");
  assert.equal(x.hub.walker.graph.get("hard")!.tries, 2);
});

test("担当が聞きたいことは、持ち主が決めるものに置き、ループは止まらない", async () => {
  const x = setup();
  await x.pass(5);
  x.think([x.work("taste"), x.work("other")]);
  await x.pass(1);
  const g = x.claim("a")!;
  x.hub.board.finish("a", { requestId: g.requestId, result: "needs_input", summary: "s", question: "青と緑のどちら?" });
  await x.pass(1);
  assert.deepEqual(x.map().forOwner.map((n: any) => [n.key, n.question]), [["taste", "青と緑のどちら?"]]);
  assert.equal(x.state("other"), "running");
});

test("受付の失敗は 1 度だけ気づきになり、ループ自身の依頼は混ざらない", async () => {
  const x = setup();
  const b = () => x.hub.board;
  b().submit("pub", { key: "k", title: "t", body: "b", capability: "x", category: "operations", checks: [{ id: "ok", text: "t" }], maxRepairs: 1 });
  const go = () => { const g = b().claim("a", ["x"])!; b().finish("a", { requestId: g.requestId, result: "done", summary: "s", checks: yes(["ok"]) }); return g.taskId; };
  const id = go();
  b().verdict("pub", { taskId: id, checks: [{ id: "ok", ok: false, evidence: "違う" }] });
  go();
  b().verdict("pub", { taskId: id, checks: yes(["ok"]) });
  await x.pass(5);
  const [s] = x.map().signals;
  assert.match(s.title, /うまくいかなかった依頼 \(operations・done\)/);
  x.think([x.work("lost")], [{ key: s.key, state: "used" }]);
  await x.pass(1);
  for (const who of ["a", "b", "c"]) { const g = x.claim(who)!; x.hub.board.finish(who, { requestId: g.requestId, result: "failed", summary: "x" }); }
  await x.pass(30);
  assert.deepEqual(x.map().signals, []);
});

test("グラフの悪い直し方は、何も変えずに理由を全部返す", () => {
  const x = setup(), edit = (a: object) => () => x.hub.walker.edit(a as never);
  assert.throws(edit({ add: [{ key: "w", kind: "work", title: "t" }, { key: "l", kind: "lesson", title: "t", after: [{ key: "w", pass: "場所" }] }] }), /w: 何のための仕事か \(for\) が無い .* w: body が無い .* w: 合格条件 \(checks\) が無い .* l: after・again・checks/);
  assert.throws(edit({ add: [x.work("p", { after: [{ key: "q", pass: "場所" }] }), x.work("q", { after: [{ key: "p", pass: "場所" }] })] }), /after が輪/);
  assert.throws(edit({ add: [x.work("p", { for: ["nowhere"] })] }), /for の nowhere がグラフに無い/);
  assert.throws(edit({ set: [{ key: "nowhere", state: "done" }] }), /nowhere がグラフに無い/);
  assert.throws(edit({ by: "agent", add: [{ key: "me", kind: "steer", title: "t" }], set: [{ key: "harness", state: "dropped" }] }), /me: 目標と一言は持ち主だけ.*harness: 目標と一言/);
  assert.throws(edit({ by: "agent", paused: true }), /持ち主だけ/);
  assert.equal(x.hub.walker.graph.get("p"), undefined);
});

test("考えるのも普通の点で、前の点の結果は線を通って次に渡る", async () => {
  const x = setup();
  await x.pass(5);
  const t = x.claim("a")!;
  assert.deepEqual([t.title, t.skills, t.tools, t.kind], ["考える", ["thinking"], ["graph_edit"], "investigate"]);
  x.hub.walker.edit({ by: "agent", add: [x.work("look", { template: "look", checks: undefined, skills: ["dev:research"] }), x.work("fix", { after: [{ key: "look", pass: "場所" }], area: "harness" }), x.work("watch", { checks: undefined, every: { minutes: 60, max: 120 } })] as never });
  x.done("a", t.requestId);
  await x.pass(1);
  const l = x.claim("b")!;
  assert.deepEqual([l.title, l.skills], ["look", ["basics", "dev:research"]]);
  assert.match(l.body, /次に渡す物 .*\n- fix へ: 場所/);
  x.done("b", l.requestId, { findings: "原因は 3 行目" });
  await x.pass(1);
  const all = [x.claim("a")!, x.claim("b")!], f = all.find((g) => g.title === "fix")!, w = all.find((g) => g.title === "watch")!;
  assert.match(f.body, /先に終わった仕事の結果:\n- look \(受け取る物: 場所\): 原因は 3 行目/);
  assert.deepEqual([f.skills, f.checks!.map((c) => c.id)], [["basics", "scene"], ["ok", "scene"]]);
  x.done(all[0] === w ? "a" : "b", w.requestId);
  await x.pass(1);
  assert.deepEqual([x.state("watch"), x.state("look")], ["open", "done"]); // 何度も進む点は、終わると待ちに戻る
  const near = (x.hub.walker.read({ key: "fix" }) as any).near.map((e: any) => `${e.src} ${e.rel} ${e.dst}`);
  assert.ok(near.includes("fix again think") && near.includes("fix after look"));
  assert.throws(() => x.hub.walker.edit({ by: "agent", add: [x.work("sly", { tools: ["graph_edit"] })] } as never), /tools と program は持ち主の設定だけ/);
  assert.throws(() => x.hub.walker.edit({ by: "agent", set: [{ key: "think", weight: 10 }] }), /think: 目標と一言は持ち主だけ/);
});

test("型どおりの判断は、モデルを呼ばずにプログラムがする", async () => {
  const x = setup({ parallel: 1 });
  await x.pass(5);
  x.think([x.work("fix", { repo: "o/r" }), { key: "lesson-a", kind: "lesson", title: "学び", body: "先に測る", for: ["harness"] }]);
  // 同じ仕事を別の名前で足せない。
  assert.throws(() => x.hub.walker.edit({ by: "agent", add: [x.work("fix-2", { title: "FIX", repo: "o/r" })] } as never), /同じ仕事が fix/);
  // できないまま上限まで返されたら、調べてから直す枝に移り、分かったことが渡る。
  for (let i = 0; i < 12 && x.hub.walker.graph.get("fix")!.tries < 2; i++) {
    await x.pass(1);
    const who = "abc"[i % 3]!, g = x.claim(who);
    if (g?.title === "fix") { assert.match(g.body, /これまでの学び:\n- 先に測る/); x.done(who, g.requestId, { result: "handoff", findings: `だめ ${i}` }); }
    else if (g) x.done(who, g.requestId);
    x.time.t += 20 * MIN;
  }
  const n = x.hub.walker.graph.get("fix")!;
  assert.deepEqual([n.plan.template, n.tries], ["investigate", 2]);
  const g = ["a", "b", "c"].map((w) => x.claim(w)).find((g) => g?.title === "fix")!;
  assert.equal(g.kind, "investigate");
  assert.match(g.body, /前に試して止まったところ/);
});

test("やる意味が無いと分かった仕事は 1 回で終わり、同じ形では出し直せない", async () => {
  const x = setup();
  await x.pass(5);
  x.think([x.work("old-news")]);
  await x.pass(1);
  const g = x.claim("a")!;
  assert.deepEqual(g.outcomes, ["moot", "ready"]);
  x.done("a", g.requestId, { outcome: "moot", findings: "もう直っている" });
  await x.pass(1);
  assert.equal(x.state("old-news"), "failed");
  assert.throws(() => x.hub.walker.edit({ by: "agent", add: [x.work("old-news")] } as never), /同じ形/);
  x.hub.walker.edit({ by: "agent", add: [x.work("old-news", { template: "investigate" })] } as never);
});

test("直したら測り直す、という輪も線だけで書ける", async () => {
  const x = setup();
  await x.pass(5);
  x.think([x.work("measure", { checks: undefined, every: { minutes: 30, max: 1440 } }), x.work("improve", { again: ["measure"] })]);
  assert.throws(() => x.hub.walker.edit({ by: "agent", add: [x.work("bad", { again: ["improve"] })] } as never), /every の付いた仕事ではない/);
  await x.pass(1);
  const g = [x.claim("a")!, x.claim("b")!], m = g.findIndex((t) => t.title === "measure");
  x.done("ab"[m]!, g[m]!.requestId);
  await x.pass(40);
  assert.equal(x.state("measure"), "open"); // 変わっていないので、まだ測り直さない
  x.hub.walker.edit({ set: [{ key: "improve", state: "dropped" }] });
  await x.pass(61);
  assert.equal(x.state("measure"), "running");
});

test("本番の設定: 仕事はどれも出せる形で、受付の直しには決まりと条件が付く", async () => {
  const time = { t: Date.parse("2027-01-02T00:00:00Z") }, hub = new Hub(memorySql(), config, { transport: fakeReceiver().transport, now: () => time.t });
  await hub.runDue();
  const t = hub.board.claim("glm", ["spare"])!;
  assert.deepEqual([t.skills, t.tools], [["graph-think"], ["graph_edit"]]);
  hub.board.finish("glm", { requestId: t.requestId, result: "done", summary: "s", findings: "f" });
  hub.walker.edit({ add: [
    { key: "fix", kind: "work", area: "harness", title: "直す", body: "あ".repeat(2400), skills: ["dev:write-code-with-intent"], for: ["harness"] },
    { key: "team", kind: "work", template: "team", title: "調べる", body: "b", for: ["repos"], checks: [{ id: "ok", text: "t" }], repo: "o/r" },
  ] as never });
  time.t += 5 * MIN;
  await hub.runDue();
  const a = hub.board.claim("gpt", ["spare"])!, c = hub.board.claim("x", ["spare"])!;
  assert.deepEqual([a.checks!.map((k) => k.id), a.skills.join(), a.body.length <= 4000], [["scene", "small", "green"], "graph-work,dev:write-code-with-intent,graph-harness", true]);
  assert.deepEqual([c.kind, c.capabilities], ["recruit", ["spare"]]);
  assert.ok(!/https?:/.test(JSON.stringify(config.graph)));
});
