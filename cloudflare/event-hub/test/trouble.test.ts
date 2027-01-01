import { test } from "node:test";
import assert from "node:assert/strict";
import { Board } from "../hub/board.ts";
import { clock, memorySql } from "./helpers.ts";

test("うまくいかなかった依頼だけを、理由と一緒に返す", () => {
  const c = clock(), sql = memorySql(), b = new Board(sql, c.now), checks = [{ id: "ok", text: "動く" }], yes = [{ id: "ok", ok: true, evidence: "e" }];
  const go = (key: string, category: string) => {
    const t = b.submit("u", { key, title: "t", body: "秘密の本文", category, checks }), g = b.claim("a", ["general"])!;
    b.finish("a", { requestId: g.requestId, result: "done", summary: "s", checks: yes });
    return t.taskId;
  };
  b.verdict("u", { taskId: go("fine", "debugging"), checks: yes });
  for (const category of ["debugging", "testing"]) {
    b.verdict("u", { taskId: go("wrong-" + category, category), checks: [{ id: "ok", ok: false, evidence: "落ちた" }], note: "まだ落ちる" });
    b.claim("a", ["general"]);
  }
  const list = b.troubles.list();
  assert.equal(list.length, 1);
  assert.deepEqual([list[0]!.repairs, list[0]!.checks, list[0]!.steps.map((s) => s.outcome)], [1, ["ok: 動く"], ["ready", "wrong"]]);
  assert.deepEqual(list[0]!.wrong, ["ok: 落ちた"]);
  assert.match(list[0]!.steps[1]!.why!, /まだ落ちる/);
  assert.doesNotMatch(JSON.stringify(list), /秘密の本文/);
  c.add(15 * 24 * 60 * 60_000);
  assert.deepEqual(b.troubles.list(), []);
});

test("新しい失敗の印を置いた時より前の失敗は、新しい失敗と数えない", () => {
  const c = clock(), sql = memorySql(), b = new Board(sql, c.now);
  b.submit("pub", { key: "old", title: "t", body: "b", capability: "old", category: "operations" });
  for (const w of ["a", "b", "c", "d", "e"]) { const g = b.claim(w, ["old"]); if (g) b.finish(w, { requestId: g.requestId, result: "failed", summary: "だめ" }); }
  assert.equal(b.troubles.fresh().length, 1);
  sql.exec("DROP TABLE harness_seen");
  const again = new Board(sql, c.now);
  assert.equal(again.troubles.fresh().length, 0);
  assert.equal(new Board(sql, c.now).troubles.fresh().length, 0);
});
