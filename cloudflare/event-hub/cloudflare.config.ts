import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// MCP Events のハブ。events.amas.dev の /mcp (ポータル用)、/duet/mcp (dots への依頼の入口) と /chatgpt/mcp (ChatGPT 用) は
// それぞれ Cloudflare Access の self-hosted アプリ (managed OAuth) で守る (README)。
// /approve/ (承認のページ) はブラウザでログインする Access アプリで守る。
// secret: ACCESS_OWNER_EMAIL・ACCESS_AUD_PORTAL・ACCESS_AUD_DUET・ACCESS_AUD_CHATGPT・ACCESS_AUD_APPROVE (cf で入れ、ここには書かない)。
export default defineConfig({
  worker: {
    name: "event-hub",
    compatibilityDate: "2026-12-01",
    entrypoint,
    workersDev: false,
    previewUrls: false,
    domains: ["events.amas.dev"],
    triggers: [triggers.scheduled({ schedule: "*/10 * * * *" })],
    exports: { HubObject: exports.durableObject({ storage: "sqlite" }) },
    env: {
      HUB: bindings.durableObject({ worker: "event-hub", exportName: "HubObject" }),
      HEALTH: bindings.kv(),
      ACCESS_OWNER_EMAIL: bindings.secret(),
      ACCESS_AUD_PORTAL: bindings.secret(),
      ACCESS_AUD_DUET: bindings.secret(),
      ACCESS_AUD_CHATGPT: bindings.secret(),
      ACCESS_AUD_APPROVE: bindings.secret(),
    },
  },
});
