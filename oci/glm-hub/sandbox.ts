import { readdir, realpath } from "node:fs/promises";
import path from "node:path";

// GPT のコマンドが読めるホームの中身。ここに無いもの (鍵・ログイン・履歴) は、後から増えたものも含めて読ませない。
// Codex は deny の下を read で開け直せないので、階層ごとに、残す名前のほかを deny に並べる。
const readable: Record<string, string[]> = {
  "": [".bashrc", ".cache", ".cargo", ".config", ".dotnet", ".gitconfig", ".go", ".local", ".npm", ".nuget", ".profile", ".rustup", "ghq", "work"],
  ".cache": ["aube", "go-build", "mise", "node-gyp", "pkg", "pnpm", "uv"],
  ".cargo": ["bin", "env", "git", "registry"],
  ".config": ["git", "mise"],
  ".local": ["bin", "libexec", "share", "state"],
  ".local/share": ["aube", "mise", "pnpm", "uv"],
  ".local/state": ["mise"],
};

export async function hidden(home: string): Promise<string[]> {
  home = await realpath(home);
  const out = new Set<string>();
  const kept = Object.entries(readable).flatMap(([dir, names]) => names.map((n) => path.join(home, dir, n)))
    .filter((p) => !(path.relative(home, p) in readable));
  for (const [dir, names] of Object.entries(readable)) {
    const entries = await readdir(path.join(home, dir)).catch((e) => { if (e.code === "ENOENT") return []; throw e; });
    for (const name of entries) {
      if (names.includes(name)) continue;
      const real = await realpath(path.join(home, dir, name)).catch(() => undefined);
      // 切れたリンクと、読んでよい場所 (dotfiles など) を指すリンクは並べない。
      if (real && !kept.some((k) => real === k || real.startsWith(k + "/"))) out.add(real);
    }
  }
  return [...out].sort();
}

/**
 * codex exec の権限。書けるのは作業フォルダと /tmp だけ。ネットワークは Codex の中継を通して外へだけ開ける:
 * この機械のポート・tailnet・Unix ソケットへは届かないので、ほかの常駐に頼んで制限の外へ出ることはできない。
 */
export function permissions(deny: string[]): string[] {
  const profile = "permissions.gpt-hub";
  return ["--enable", "network_proxy",
    "-c", 'default_permissions="gpt-hub"',
    "-c", profile + '.extends=":workspace"',
    "-c", profile + ".filesystem={" + deny.map((p) => JSON.stringify(p) + '="deny"').join(",") + "}",
    "-c", profile + ".network.enabled=true",
    "-c", profile + '.network.domains={"*"="allow"}'];
}

/** 依存を入れるときの置き場。共有のものは書けないので、1 回ごとの一時フォルダに向ける。 */
export function caches(dir: string): Record<string, string> {
  return {
    TMPDIR: dir, TEMP: dir, TMP: dir, AGENT_SCRATCH: dir,
    npm_config_cache: dir + "/npm", UV_CACHE_DIR: dir + "/uv", PIP_CACHE_DIR: dir + "/pip", XDG_CACHE_HOME: dir + "/xdg",
    CARGO_HOME: dir + "/cargo", GOCACHE: dir + "/go-build", GOMODCACHE: dir + "/go-mod", GOFLAGS: "-modcacherw",
  };
}
