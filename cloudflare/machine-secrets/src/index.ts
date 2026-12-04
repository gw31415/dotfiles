// マシンの秘密の控えを取り出す。
//
//   GET /<name>   RESTORE_TOKEN   Secrets Store の値 (base64) をそのまま返す
//
// RESTORE_TOKEN は普段は誰も控えない乱数で、`secrets.mjs restore` が取り出すあいだだけ差し替える。
import { env } from "cloudflare:workers";
import layout from "../secrets.json" with { type: "json" };

async function secret(binding: string): Promise<string> {
	const b = (env as unknown as Record<string, SecretsStoreSecret | undefined>)[binding];
	try {
		return (await b?.get()) ?? "";
	} catch {
		return "";
	}
}

async function authorized(req: Request): Promise<boolean> {
	const got = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
	const want = await secret("RESTORE_TOKEN");
	if (!want || !got) return false;
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest("SHA-256", enc.encode(got)),
		crypto.subtle.digest("SHA-256", enc.encode(want)),
	]);
	return crypto.subtle.timingSafeEqual(a, b);
}

const text = (body: string, status = 200) =>
	new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

export default {
	async fetch(req) {
		if (req.method !== "GET") return text("method not allowed\n", 405);
		if (!(await authorized(req))) return text("unauthorized\n", 401);
		const name = new URL(req.url).pathname.slice(1);
		if (name === "") return text("ok\n");
		if (!Object.hasOwn(layout.secrets, name)) return text("not found\n", 404);
		const value = await secret(name.toUpperCase());
		return value ? text(value) : text("not stored\n", 404);
	},
} satisfies ExportedHandler;
