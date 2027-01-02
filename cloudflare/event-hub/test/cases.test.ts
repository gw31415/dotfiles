// 依頼の流れの確認例 (cases.json)。実際の失敗が足りない確認を見つけたら、そこに 1 例足す。
// 例はどれも同じ順で回すので、流れを変える前と後を同じ例で比べられる。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Board } from "../hub/board.ts";
import { clock, memorySql } from "./helpers.ts";

type Step = Record<string, any>;
const cases = JSON.parse(fs.readFileSync(new URL("cases.json", import.meta.url), "utf8")) as { name: string; task: Step; steps: Step[] }[];

/** expect に書いた欄だけを比べる。配列は長さも比べる。 */
function like(actual: any, expected: any, at: string) {
  if (Array.isArray(expected)) {
    assert.equal(actual?.length, expected.length, `${at}: 長さ ${JSON.stringify(actual)}`);
    expected.forEach((e, i) => like(actual[i], e, `${at}[${i}]`));
  } else if (expected && typeof expected === "object") {
    assert.ok(actual, `${at} が無い`);
    for (const [k, v] of Object.entries(expected)) like(actual[k], v, `${at}.${k}`);
  } else assert.equal(actual, expected, at);
}

for (const c of cases) test(c.name, () => {
  const time = clock(), sql = memorySql();
  const names = new Set(["gpt", "glm"]);
  let b = new Board(sql, time.now, undefined, undefined, names);
  const { taskId } = b.submit("user", { key: "k", title: "title", body: "body", ...c.task });
  const held: Record<string, string> = {};
  c.steps.forEach((s, i) => {
    const at = `${i + 1} 番目`;
    b = new Board(sql, time.now, undefined, undefined, names); // どこで作り直されても続く
    if (s.wait) { time.add(s.wait * 60_000); return; }
    const args = { taskId, requestId: held[s.as] };
    const run = () => {
      if (s.claim) { const { task: t } = b.claimWithTrace(s.as, s.claim, undefined, undefined, s.runId); if (t) held[s.as] = t.requestId; return t; }
      if (s.trace) return b.trace(s.trace); // その担当の記録。新しい順
      if (s.report) return b.evaluation.report(time.now(), s.report).rows; // その担当の採点
      if (s.renew) return b.renew(s.as, { ...s.renew, requestId: args.requestId });
      if (s.finish) return b.finish(s.as, { summary: "ok", ...s.finish, requestId: args.requestId });
      if (s.operation) return b.operation(s.as, { ...s.operation, requestId: args.requestId });
      if (s.verdict) return b.verdict("user", { ...s.verdict, taskId });
      if (s.answer) return b.answer("user", { answer: s.answer, taskId, ...(s.acceptFlow ? { acceptFlow: true } : {}) });
      if (s.cancel) return b.cancel("user", taskId);
      return b.status("user", taskId);
    };
    if (s.throws) { assert.throws(run, new RegExp(s.throws), at); return; }
    const out = run();
    if ("expect" in s || s.status) like(out, s.status ?? s.expect, at);
  });
});
