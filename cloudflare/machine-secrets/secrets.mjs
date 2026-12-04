// マシンの秘密を Cloudflare Secrets Store に控える・取り出す。cf のログインが要る (OCI で動かす)。
//
//   node secrets.mjs save <name>        secrets.json の path をこのマシンから読んで控える
//   node secrets.mjs save <name> -      標準入力を控える (dir は tar.gz を渡す。Pi の分は Mac から流す)
//   node secrets.mjs restore <name>     path に書き戻す (既にあれば止まる)
//   node secrets.mjs restore <name> -   標準出力に出す (dir は tar.gz)
//   node secrets.mjs save-host oci      host が oci のものをまとめて控える (restore-host で戻す)
//   node secrets.mjs list               控えてある名前と更新日時
//   node secrets.mjs deploy             Worker を当てる (secrets.json に名前を足したとき)
//
// Secrets Store の値は API からは読めないので、取り出しは Worker (src/index.ts) を通す。
// そのあいだだけ RESTORE_TOKEN を乱数に差し替え、終わったら別の乱数に戻す。
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const layout = JSON.parse(readFileSync(join(here, "secrets.json"), "utf8"));
const die = (msg) => {
	console.error(msg);
	process.exit(1);
};

// cf は複数のアカウントが見えると止まるので、secrets.json の account の名前で ID を引いて渡す。
const run = (args, env) =>
	execFileSync("npx", ["--no-install", "cf", ...args], {
		cwd: here,
		encoding: "utf8",
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
const accountId =
	process.env.CLOUDFLARE_ACCOUNT_ID ||
	(JSON.parse(run(["accounts", "list"])).find((a) => a.name === layout.account)?.id ??
		die(`Cloudflare のアカウント ${layout.account} が見えない (cf auth login)`));
const cf = (...args) => run(args, { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId });
const parseList = (out) => JSON.parse(out.slice(out.indexOf("[")));
const existing = () =>
	new Map(
		parseList(
			cf("secrets-store", "secrets", "list", "--store-id", layout.storeId, "--search", `${layout.prefix}_`, "--per-page", "100"),
		).map((s) => [s.name, s]),
	);

function put(suffix, value) {
	const name = `${layout.prefix}_${suffix}`;
	if (!value) die(`${name}: 値が空`);
	const dir = mkdtempSync(join(tmpdir(), "machine-secrets-"));
	try {
		const body = join(dir, "body.json");
		const cur = existing().get(name);
		if (cur) {
			writeFileSync(body, JSON.stringify({ value }), { mode: 0o600 });
			cf("secrets-store", "secrets", "edit", cur.id, "--store-id", layout.storeId, "--body", `@${body}`);
		} else {
			const comment = "dotfiles cloudflare/machine-secrets";
			writeFileSync(body, JSON.stringify([{ name, value, scopes: ["workers"], comment }]), { mode: 0o600 });
			cf("secrets-store", "secrets", "create", layout.storeId, "--body", `@${body}`);
		}
		return cur ? "updated" : "created";
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const expand = (p) => p.replace(/^~(?=\/)/, homedir());
const entry = (name) => layout.secrets[name] ?? die(`${name} は secrets.json に無い`);

function pack(e) {
	const p = expand(e.path);
	if (e.kind === "dir") return execFileSync("tar", ["-C", dirname(p), "-czf", "-", basename(p)]);
	return readFileSync(p);
}

function unpack(e, bytes) {
	const p = expand(e.path);
	if (existsSync(p)) die(`${p} が既にある (消してからやり直す)`);
	mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
	if (e.kind === "dir") {
		execFileSync("tar", ["-C", dirname(p), "-xzf", "-"], { input: bytes });
	} else {
		writeFileSync(p, bytes, { mode: Number.parseInt(e.mode ?? "600", 8) });
	}
}

async function fetchValue(name) {
	const token = randomBytes(32).toString("hex");
	put("RESTORE_TOKEN", token);
	try {
		const auth = { authorization: `Bearer ${token}` };
		// 差し替えた値が Worker に届くまで少しかかる。
		for (let i = 0; i < 20; i++) {
			const r = await fetch(`${layout.url}/`, { headers: auth });
			if (r.ok) break;
			await new Promise((ok) => setTimeout(ok, 3000));
		}
		const r = await fetch(`${layout.url}/${name}`, { headers: auth });
		if (!r.ok) die(`${name}: ${r.status} ${await r.text()}`);
		return Buffer.from(await r.text(), "base64");
	} finally {
		put("RESTORE_TOKEN", randomBytes(32).toString("hex"));
	}
}

const [cmd, name, from] = process.argv.slice(2);
switch (cmd) {
	case "save": {
		const e = entry(name);
		const bytes = from === "-" ? readFileSync(0) : pack(e);
		console.error(`${put(name, bytes.toString("base64"))} ${layout.prefix}_${name} (${bytes.length} bytes)`);
		break;
	}
	case "restore": {
		const e = entry(name);
		const bytes = await fetchValue(name);
		if (from === "-") process.stdout.write(bytes);
		else {
			unpack(e, bytes);
			console.error(`${expand(e.path)} に戻した`);
		}
		break;
	}
	case "save-host":
	case "restore-host": {
		// 指定したマシン (oci など) の分を、このマシンのパスとの間でまとめて控える・戻す。
		const names = Object.keys(layout.secrets).filter((k) => layout.secrets[k].host === name);
		for (const k of names) {
			const e = layout.secrets[k];
			if (cmd === "save-host") {
				const bytes = pack(e);
				console.error(`${put(k, bytes.toString("base64"))} ${layout.prefix}_${k} (${bytes.length} bytes)`);
			} else {
				unpack(e, await fetchValue(k));
				console.error(`${expand(e.path)} に戻した`);
			}
		}
		break;
	}
	case "list": {
		const have = existing();
		for (const k of Object.keys(layout.secrets)) {
			const s = have.get(`${layout.prefix}_${k}`);
			console.log(`${k}\t${layout.secrets[k].host}\t${s ? s.modified : "未保存"}`);
		}
		break;
	}
	case "deploy":
		// binding は値が無いと当たらないので、RESTORE_TOKEN を乱数で作っておく (秘密は先に save しておく)。
		put("RESTORE_TOKEN", randomBytes(32).toString("hex"));
		execFileSync("npx", ["--no-install", "cf", "deploy"], {
			cwd: here,
			stdio: "inherit",
			env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId },
		});
		break;
	default:
		die("使い方: node secrets.mjs save|restore <name> [-] / list");
}
