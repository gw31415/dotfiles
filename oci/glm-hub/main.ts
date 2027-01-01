import fs from "node:fs/promises";
import { createServer } from "node:net";
import { offers, rest } from "./budget.ts";
import { capabilities, Daemon, HEARTBEAT_MS, loadConfig, modelName, serveConnection, Store, type Config } from "./lib.ts";
import { forHub, Run } from "./notes.ts";
import { salvage, work, type Model } from "./work.ts";

/** OpenAI の鍵は後から置ける (mise run harness:openai-key)。無い間は、その受け手は何も取らない。 */
async function keyOf(cfg: Config): Promise<string | undefined> {
  const sec = JSON.parse(await fs.readFile(cfg.secretsFile, "utf8")) as { zaiApiKey?: string; openaiApiKey?: string };
  return cfg.target === "openai" ? sec.openaiApiKey : sec.zaiApiKey;
}
async function modelOf(cfg: Config): Promise<Model> {
  if (cfg.target === "gpt") return (await import("./gpt.ts")).gpt(cfg);
  if (cfg.target === "glm" && !await keyOf(cfg)) throw new Error(`${cfg.secretsFile} に zaiApiKey が要る`);
  return (await import("./glm.ts")).glm(cfg, () => keyOf(cfg));
}

async function start(cfg: Config) {
  const model = await modelOf(cfg), store = new Store(cfg.stateDir);
  await store.init();
  const daemon = new Daemon(store, {
    work: async (t, signal) => { const r = await work(cfg, t, model, signal); await rest(cfg, r); return r; },
    salvage: (t) => salvage(cfg, t),
    notes: async (id) => {
      const n = await new Run(cfg.stateDir, id).notes();
      return n && forHub(n);
    },
    team: (id, team) => new Run(cfg.stateDir, id).meet(team),
    now: Date.now,
  });
  await daemon.recover();
  const offer = { model: modelName(cfg), capabilities: () => offers(cfg, capabilities(cfg), () => keyOf(cfg)) };
  const server = createServer((sock) => serveConnection(sock, daemon, offer));
  await new Promise<void>((ok) => server.listen(cfg.port, cfg.host, ok));
  console.log(`待ち受け ${cfg.host}:${cfg.port}、モデル ${offer.model}`);
  setInterval(() => { daemon.beat().catch((e) => console.error(`合図を送れなかった: ${(e as Error).message}`)); }, HEARTBEAT_MS);
  setInterval(() => { void store.prune(Date.now()); }, 3_600_000);
  void daemon.pump();
}

start(loadConfig()).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
