// マシンの秘密の控えを取り出す。公開の入口は無く、キューの要求でだけ動く。
//
//   キューの要求 { name, url }  →  Secrets Store の値 (base64) を url へ POST する
//
// url は tailnet (MagicDNS の *.ts.net) の http に限り、Tunnel (VPC Network binding) を通して送る。
// 要求を積めるのは Cloudflare のアカウントにログインできる者だけで、値は tailnet の外へは出ない。
import { env } from "cloudflare:workers";
import layout from "../secrets.json" with { type: "json" };

type Request = { name: string; url: string };
type Env = Record<string, SecretsStoreSecret | undefined> & { TAILNET: Fetcher };

async function secret(binding: string): Promise<string> {
	const b = (env as unknown as Env)[binding] as SecretsStoreSecret | undefined;
	try {
		return (await b?.get()) ?? "";
	} catch {
		return "";
	}
}

function target(raw: string): URL | undefined {
	try {
		const u = new URL(raw);
		return u.protocol === "http:" && u.hostname.endsWith(".ts.net") ? u : undefined;
	} catch {
		return undefined;
	}
}

async function handle({ name, url }: Request): Promise<void> {
	const to = target(url);
	if (!to) {
		console.error(`拒否: tailnet の http ではない宛先 ${url}`);
		return;
	}
	const send = (body: string, status: string) =>
		(env as unknown as Env).TAILNET.fetch(to, {
			method: "POST",
			headers: { "content-type": "text/plain; charset=utf-8", "x-machine-secrets-status": status },
			body,
		});
	if (!Object.hasOwn(layout.secrets, name)) {
		await send(`${name} は secrets.json に無い\n`, "not-found");
		return;
	}
	const value = await secret(name.toUpperCase());
	const r = await send(value || `${name} は控えていない\n`, value ? "ok" : "not-stored");
	if (!r.ok) console.error(`${name}: 受け口が ${r.status} を返した`);
}

export default {
	async queue(batch) {
		for (const m of batch.messages) {
			try {
				await handle(m.body as Request);
			} catch (e) {
				console.error(`${(m.body as Request)?.name}: ${e}`);
			}
			m.ack();
		}
	},
} satisfies ExportedHandler;
