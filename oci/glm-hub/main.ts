import fs from "node:fs/promises";
import { createServer } from "node:net";
import { capabilities, Daemon, HEARTBEAT_MS, loadConfig, modelName, serveConnection, Store, type Config } from "./lib.ts";
import { forHub, Run } from "./notes.ts";
import { salvage, work, type Model } from "./work.ts";

async function modelOf(cfg: Config): Promise<Model> {
  if (cfg.target === "gpt") return (await import("./gpt.ts")).gpt(cfg);
  const sec = JSON.parse(await fs.readFile(cfg.secretsFile, "utf8")) as { zaiApiKey?: string };
  if (!sec?.zaiApiKey) throw new Error(`${cfg.secretsFile} に zaiApiKey が要る`);
  return (await import("./glm.ts")).glm(cfg, sec.zaiApiKey);
}

async function start(cfg: Config) {
  const model = await modelOf(cfg), store = new Store(cfg.stateDir);
  await store.init();
  const daemon = new Daemon(store, {
    work: (t, signal) => work(cfg, t, model, signal),
    salvage: (t) => salvage(cfg, t),
    notes: async (id) => {
      const n = await new Run(cfg.stateDir, id).notes();
      return n && forHub(n);
    },
    now: Date.now,
  });
  await daemon.recover();
  const offer = { model: modelName(cfg), capabilities: capabilities(cfg) };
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
