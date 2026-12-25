import { loadConfig, start } from "./lib.ts";

start(loadConfig()).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
