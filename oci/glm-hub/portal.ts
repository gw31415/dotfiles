// 認証は OCI の受け手だけで処理し、モデルにトークンを渡さない。
import { readFile, writeFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const dir = homedir() + "/.config/amas-hub";
const endpoint = "https://mcp.amas.dev/mcp";
const oauth = "https://gw31415.cloudflareaccess.com/cdn-cgi/access/oauth/";
const read = async (name: string) => JSON.parse(await readFile(dir + "/" + name + ".json", "utf8"));

async function exchange(params: Record<string,string>) {
  const { client_id } = await read("registration");
  const response = await fetch(oauth + "token", { method: "POST", signal: AbortSignal.timeout(20000),
    body: new URLSearchParams({ client_id, resource: endpoint, ...params }) });
  const data = await response.json() as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number | string;
    error?: string;
  };
  if (!response.ok || !data.access_token) throw new Error(data.error || "OAuth failed");
  const token = { ...data, refresh_token: data.refresh_token || params.refresh_token,
    expires: Date.now() + Number(data.expires_in || 900) * 1000 };
  await writeFile(dir + "/token.tmp", JSON.stringify(token), { mode: 0o600 });
  await rename(dir + "/token.tmp", dir + "/token.json");
}

async function access() {
  let token;
  try { token = await read("token"); } catch { throw new Error("Amas MCP の初回認証が必要です"); }
  if (token.expires < Date.now() + 60000) {
    await promisify(execFile)("flock", [dir + "/refresh.lock", process.execPath, fileURLToPath(import.meta.url), "refresh"]);
    token = await read("token");
  }
  return token.access_token;
}

export async function portal(method: string, params: object) {
  const token = await access();
  let session = "";
  async function rpc(id: number | undefined, method: string, params: object) {
    const response = await fetch(endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(120000),
      headers: { Authorization: "Bearer " + token, Accept: "application/json, text/event-stream",
        "Content-Type": "application/json", "MCP-Protocol-Version": "2025-06-18",
        ...(session ? { "Mcp-Session-Id": session } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    if (!response.ok) throw new Error("Amas MCP HTTP " + response.status);
    session = response.headers.get("mcp-session-id") || session;
    if (!id) { await response.body?.cancel(); return; }
    const unpack = (msg: any) => {
      if (msg.error) throw new Error("Amas MCP RPC " + msg.error.code);
      return msg.result;
    };
    if (!response.headers.get("content-type")?.includes("event-stream")) return unpack(await response.json());
    let buffer = "";
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop()!;
      for (const line of lines) if (line.startsWith("data:")) {
        const msg = JSON.parse(line.slice(5));
        if (msg.id === id) return unpack(msg);
      }
    }
    throw new Error("Amas MCP disconnected");
  }
  await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ama-event-hub", version: "1" } });
  await rpc(undefined, "notifications/initialized", {});
  return rpc(2, method, params);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode === "refresh") {
    const token = await read("token");
    if (token.expires < Date.now() + 60000) await exchange({ grant_type: "refresh_token", refresh_token: token.refresh_token });
  } else if (mode === "approve") {
    const device = await read("device");
    let interval = device.interval || 5;
    for (let i = 0; i < device.expires_in; i += interval) {
      await new Promise(resolve => setTimeout(resolve, interval * 1000));
      try {
        await exchange({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: device.device_code });
        console.log("authorized"); break;
      } catch (e) {
        if ((e as Error).message === "slow_down") interval += 5;
        else if ((e as Error).message !== "authorization_pending") throw e;
      }
    }
  } else if (mode === "check") {
    const { tools } = await portal("tools/list", {});
    console.log(tools.length, tools.map((t: any) => t.name).slice(0, 6));
  }
}
