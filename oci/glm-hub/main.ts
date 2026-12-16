// GLM の受け手の入口。中身は lib.ts の先頭。
import { loadConfig, start } from "./lib.ts";

start(loadConfig()).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
