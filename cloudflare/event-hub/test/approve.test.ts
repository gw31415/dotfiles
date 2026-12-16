import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../hub/core.ts";
import { approvalPage } from "../hub/approve.ts";
import { clock, fakeReceiver, memorySql, testConfig } from "./helpers.ts";

function hubWithTask() {
  const base = testConfig();
  const hub = new Hub(memorySql(), testConfig({
    approval: { path: "/approve/", audienceEnv: "AUD_A", baseUrl: "https://hub.example.com/approve/", ttlMs: 3_600_000, maxPending: 5 },
    eventTypes: [...base.eventTypes, {
      name: "task.requested", description: "t", inputSchema: { type: "object", additionalProperties: false, properties: {} },
      payloadSchema: { type: "object", additionalProperties: false, required: ["requestId", "requestedAt", "title", "body"], properties: {
        requestId: { type: "string", pattern: "^req_[a-f0-9]{24}$", maxLength: 28 }, requestedAt: { type: "string", format: "date-time" },
        title: { type: "string", minLength: 1, maxLength: 80 }, body: { type: "string", minLength: 1, maxLength: 100 } } },
      to: "required", approval: true,
    }],
    principals: base.principals.map((p) => p.name === "pub" ? { ...p, canPublish: [...p.canPublish, { name: "task.requested", to: ["reader"] }] } : p),
  }), { transport: fakeReceiver().transport, now: clock().now });
  return hub;
}

test("the page lists, shows escaped, and acts only on same-origin posts", () => {
  const hub = hubWithTask();
  const { requestId } = hub.publish("pub", "task.requested", { title: "<b>題</b>", body: "本文 <script>x</script>" }, "reader") as { requestId: string };
  const list = approvalPage(hub, "GET", "", null, false);
  assert.equal(list.status, 200);
  assert.match(list.html, /承認待ち \(1\)/);
  assert.ok(!list.html.includes("<b>題</b>"));
  const one = approvalPage(hub, "GET", requestId, null, false);
  assert.match(one.html, /&lt;script&gt;/);
  assert.ok(!one.html.includes("<script>"));
  const form = new URLSearchParams({ action: "approve" });
  assert.equal(approvalPage(hub, "POST", requestId, form, false).status, 403);
  assert.equal(approvalPage(hub, "POST", requestId, new URLSearchParams({ action: "x" }), true).status, 400);
  assert.equal(approvalPage(hub, "GET", "req_nope", null, false).status, 404);
  const done = approvalPage(hub, "POST", requestId, form, true);
  assert.equal(done.status, 200);
  assert.match(done.html, /承認しました/);
  assert.equal(approvalPage(hub, "POST", requestId, form, true).status, 404);
  assert.equal(hub.heldList().length, 0);
});
