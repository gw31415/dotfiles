import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import layout from "./secrets.json" with { type: "json" };

// マシンの秘密を Secrets Store から読み出すだけの Worker。書き込みは secrets.mjs が cf で直接行う。
// 秘密ごとに 1 つ binding を持つ (binding 名は秘密の名前を大文字にしたもの) ほか、
// RESTORE_TOKEN (誰も控えない乱数。取り出すあいだだけ secrets.mjs が差し替える) を持つ。
const store = (name: string) =>
	bindings.secretsStoreSecret({ storeId: layout.storeId, secretName: `${layout.prefix}_${name}` });

export default defineConfig({
	worker: {
		name: "machine-secrets",
		compatibilityDate: "2026-12-01",
		entrypoint,
		env: {
			...Object.fromEntries(Object.keys(layout.secrets).map((k) => [k.toUpperCase(), store(k)])),
			RESTORE_TOKEN: store("RESTORE_TOKEN"),
		},
	},
});
