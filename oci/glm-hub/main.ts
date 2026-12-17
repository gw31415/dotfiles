import { loadConfig, start } from "./lib.ts";

// GPT は受信処理だけを共有し、GLM の鍵や作業場所は使わない。
const config = process.env.GPT_HUB === "1" ? {
  host: "127.0.0.1", port: 8831, provider: "codex", model: "default",
  stateDir: process.env.HOME + "/.local/state/gpt-hub",
  repos: process.env.HOME + "/ghq/github.com", workDir: process.env.HOME + "/work/gpt-hub", secretsFile: "",
} : loadConfig();

start(config).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
