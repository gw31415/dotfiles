import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// MCP Events のハブ。events.amas.dev の /mcp (ポータル用) と /chatgpt/mcp (ChatGPT 用) は
// それぞれ Cloudflare Access の self-hosted アプリ (managed OAuth) で守る (README)。
// secret: ACCESS_OWNER_EMAIL・ACCESS_AUD_PORTAL・ACCESS_AUD_CHATGPT (cf で入れ、ここには書かない)。
// OCI_TUNNEL: OCI の Tunnel tailnet-relay への Workers VPC の束縛。受け手 (GLM 127.0.0.1:8830、GPT 127.0.0.1:8831) へハブからつなぐ。
// Tunnel の id は鍵ではない (動かすには別の token が要る)。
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
      VERSION: bindings.versionMetadata(),
      ACCESS_OWNER_EMAIL: bindings.secret(),
      ACCESS_AUD_PORTAL: bindings.secret(),
      ACCESS_AUD_CHATGPT: bindings.secret(),
      OCI_TUNNEL: bindings.vpcNetwork({ tunnelId: "e1121905-a850-4129-87d4-d561bc901ff3" }),
    },
  },
});
