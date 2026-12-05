import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import layout from "./secrets.json" with { type: "json" };

// マシンの秘密を Secrets Store から読み出すだけの Worker。書き込みは secrets.mjs が cf で直接行う。
// 公開の入口は持たない (workers.dev もプレビュー URL もルートも無し)。secrets.mjs がキューに
// 「どの秘密を・どこへ」を積むと起き、値を Tunnel (rex-oci) 経由で tailnet 上の受け口へ POST する。
// 秘密ごとに 1 つ binding を持つ (binding 名は秘密の名前を大文字にしたもの)。
const store = (name: string) =>
	bindings.secretsStoreSecret({ storeId: layout.storeId, secretName: `${layout.prefix}_${name}` });

export default defineConfig({
	worker: {
		name: "machine-secrets",
		compatibilityDate: "2026-12-01",
		entrypoint,
		workersDev: false,
		previewUrls: false,
		triggers: [triggers.queue({ name: layout.queue, maxBatchSize: 1, maxRetries: 0 })],
		env: {
			...Object.fromEntries(Object.keys(layout.secrets).map((k) => [k.toUpperCase(), store(k)])),
			TAILNET: bindings.vpcNetwork({ tunnelId: layout.tunnelId }),
		},
	},
});
