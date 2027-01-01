import { test } from "node:test";
import assert from "node:assert/strict";
import { check, flowSchema, parse, template, TEMPLATES } from "../hub/flow.ts";
import { assertSchema, validate } from "../hub/schema.ts";

const n = (next: Record<string, string>) => Object.entries(next).map(([on, to]) => ({ on, to }));
const S = (id: string, kind: string, next: Record<string, string>, more = {}) => ({ id, kind, next: n(next), ...more });
const work = S("work", "work", { ready: "check" }), ok = S("check", "review", { passed: "done", wrong: "work" });
const look = (next: Record<string, string>, branches: object[] = [{ id: "a" }, { id: "b" }]) => S("look", "parallel", next, { branches });
const errors = (stages: object[], checks = ["c"], start?: string) => {
  const input = { start: start ?? (stages[0] as { id: string }).id, stages };
  assert.deepEqual(validate(flowSchema, input), []);
  return check(parse(input), { checks, capability: "general", solo: new Set(["gpt", "glm"]) });
};

test("ひな形は、どの組み合わせも検査を通る", () => {
  assertSchema(flowSchema);
  for (const t of TEMPLATES) for (const verify of ["none", "submitter", "other"] as const) for (const checks of [undefined, [{}]])
    assert.deepEqual(check(template({ template: t, verify, checks }), { checks: checks && t !== "look" ? ["c"] : [], capability: "general", trusted: verify === "none" }), []);
});

test("悪い流れは、どこが悪いかを添えて断る", () => {
  const cases: [string, object[], RegExp, string[]?][] = [
    ["無い段階", [S("work", "work", { ready: "chekc" })], /^work: ready の行き先 chekc という段階が無い$/],
    ["着けない段階", [work, ok, S("extra", "work", { ready: "check" })], /^extra: どこからも着けない$/],
    ["終わりに着けない輪", [S("a", "investigate", { ready: "b" }), S("b", "investigate", { ready: "a" })], /a: ここからは done に着けない \/ b: ここからは/],
    ["行き先の無い結果", [work, S("check", "verify", { passed: "done" })], /^check: 結果 wrong の行き先が無い$/],
    ["使えない結果", [work, S("check", "verify", { passed: "done", wrong: "work", maybe: "done" })], /^check: maybe という結果は verify/],
    ["確かめずに終わる", [S("work", "work", { ready: "done" })], /確かめないまま done に着く道がある \(条件 c\)/],
    ["抜け道で確かめずに終わる", [S("work", "work", { ready: "check", trivial: "done" }), ok], /確かめないまま done/],
    ["一部の条件だけ確かめる", [work, { ...ok, checks: ["c"] }], /条件 d/, ["c", "d"]],
    ["確かめた後に作り直して終わる", [work, S("check", "review", { passed: "more", wrong: "work" }), S("more", "work", { ready: "done" })], /確かめないまま done/],
    ["違ったのに終わる", [work, S("check", "review", { passed: "done", wrong: "done" })], /確かめないまま done/],
    ["自分で確かめる", [{ ...work, capability: "gpt" }, { ...ok, kind: "verify", capability: "gpt" }], /^check: gpt が自分の成果を確かめる形になる/],
    ["条件が無いのに確かめる", [work, ok], /確かめる条件が無い/, []],
    ["合流しない枝", [look({ ready: "work" }), work, ok], /^look: 枝の後は merge/],
    ["枝を通らない合流", [S("s", "investigate", { ready: "look", skip: "join" }), look({ ready: "join" }), S("join", "merge", { ready: "work" }), work, ok], /^join: 枝を通らずに merge/],
    ["1 本だけの枝", [look({ ready: "join" }, [{ id: "a" }]), S("join", "merge", { ready: "done" })], /枝は 2 本以上/, []],
    ["全部が無くてもよい枝", [look({ ready: "join" }, [{ id: "a", optional: true }, { id: "b", optional: true }]), S("join", "merge", { ready: "done" })], /全部の枝が optional/, []],
    ["増えすぎた枝", [look({ ready: "join" }), S("join", "merge", { ready: "again" }), { ...look({ ready: "j2" }, [{ id: "c" }, { id: "d" }, { id: "e" }]), id: "again" }, S("j2", "merge", { ready: "done" })], /枝は全部で 4 本まで/, []],
    ["決める段階を通らない専門家", [S("s", "investigate", { ready: "team" }), S("team", "parallel", { ready: "join" }), S("join", "merge", { ready: "done" })], /^team: branches を省けるのは、recruit の ready/, []],
    ["専門家を決めただけで終わる", [S("who", "recruit", { ready: "done" }), work, ok], /^who: ready の次は、branches を書かない parallel/],
    ["専門家が枝にならない", [S("who", "recruit", { ready: "look" }), look({ ready: "join" }), S("join", "merge", { ready: "done" })], /^who: ready の次は、branches を書かない parallel/, []],
    ["戻る逃げ道", [work, S("check", "review", { passed: "done", wrong: "work", stuck: "work" })], /^check: stuck は前の段階に戻せない/],
    ["同じ id", [work, ok, work], /^work: 同じ id が 2 つある$/],
    ["枝が編集する", [{ ...work, branches: [{ id: "a" }, { id: "b" }] }, ok], /^work: branches は parallel だけ/],
  ];
  for (const [name, stages, want, checks] of cases) assert.match(errors(stages, checks).join(" / "), want, name);
  assert.match(check(parse({ start: "nope", stages: [work, ok] }), { checks: ["c"], capability: "general" }).join(), /start: nope/);
  assert.throws(() => parse({ start: "w", stages: [{ id: "w", kind: "work", next: [{ on: "ready", to: "a" }, { on: "ready", to: "b" }] }] }), /w: 同じ結果の行き先が 2 つ/);
});

test("道ごとに分けて確かめても、全部そろえば通る", () => {
  assert.deepEqual(errors([work, S("check", "verify", { passed: "own", wrong: "work" }, { checks: ["c"] }), S("own", "review", { passed: "done", wrong: "work" }, { checks: ["d"] })], ["c", "d"]), []);
});
