// 点に付いたスキルを名前で引き、動かすときに本文を読み込む。依頼にもグラフにも、写しは持たない。
//   graph-think など、受け手の中のもの: ./skills/<名前>/SKILL.md
//   dev:write-code-with-intent など、dotfiles のプラグインのもの: <機種>/plugins/<plugin>/skills/<skill>/SKILL.md
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Task } from "./lib.ts";

const HERE = fileURLToPath(new URL("./skills/", import.meta.url)), ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MAX = 9000;

const list = (dir: string) => fs.readdir(dir).catch(() => [] as string[]);
/** 名前と置き場所。 */
export async function catalog(): Promise<Map<string, string>> {
  const found = new Map((await list(HERE)).map((n) => [n, `${HERE}${n}/SKILL.md`]));
  for (const top of await list(ROOT)) for (const plugin of await list(`${ROOT}${top}/plugins`))
    for (const s of await list(`${ROOT}${top}/plugins/${plugin}/skills`)) found.set(`${plugin}:${s}`, `${ROOT}${top}/plugins/${plugin}/skills/${s}/SKILL.md`);
  return found;
}
const parts = (text: string) => {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  return { description: /^description:\s*(.+)$/m.exec(m?.[1] ?? "")?.[1] ?? "", body: (m?.[2] ?? text).trim() };
};

/** 名前が無ければ、語を含むスキルの名前と説明の一覧。 */
export async function readSkill(name?: string, query = ""): Promise<unknown> {
  const all = await catalog();
  if (name) {
    const file = all.get(name);
    if (!file) throw new Error(`${name} というスキルは無い。name を省くと一覧が出る`);
    return { name, body: parts(await fs.readFile(file, "utf8")).body };
  }
  const rows = await Promise.all([...all].map(async ([n, file]) => ({ name: n, description: parts(await fs.readFile(file, "utf8").catch(() => "")).description.slice(0, 200) })));
  return rows.filter((r) => r.description && `${r.name} ${r.description}`.toLowerCase().includes(query.toLowerCase()));
}

/** この点が読むスキル: 共通のもの、することの種類のもの、役があれば専門家のもの、点に付いたもの。 */
export const skillsOf = (t: Task) => [...new Set(["basics", t.kind, ...(t.role ? ["expert"] : []), ...(t.skills ?? [])])];

export async function load(names: string[]): Promise<string> {
  const all = await catalog();
  return (await Promise.all(names.map(async (n) => {
    const file = all.get(n);
    if (!file) return `## ${n}\n\n(このスキルは見つからなかった。無いまま進め、findings に書く)`;
    const { body } = parts(await fs.readFile(file, "utf8"));
    return `## ${n}\n\n${body.length > MAX ? body.slice(0, MAX).toWellFormed() + `\n\n(続きは skill_read の name: ${n})` : body}`;
  }))).join("\n\n");
}
