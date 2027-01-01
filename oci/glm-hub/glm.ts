// GLM と OpenAI の API を pi (@earendil-works/pi-coding-agent の SDK) で動かす。
import path from "node:path";
import {
  createAgentSession, DefaultResourceLoader, isToolCallEventType, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { outside, shellBlock } from "./guard.ts";
import type { Config } from "./lib.ts";
import { recentRepos } from "./place.ts";
import { graphFor, harnessReview, opener, saver, toolsFor } from "./tools.ts";
import { withScratch, type Model } from "./work.ts";

const guard = (dir: string) => ({
  name: "glm-hub-guard",
  factory: (pi: ExtensionAPI) => {
    pi.on("tool_call", async (event) => {
      if (isToolCallEventType("bash", event)) {
        const why = shellBlock(event.input.command);
        if (why) return { block: true, reason: `この作業では使えない (${why})` };
      }
      if ((isToolCallEventType("write", event) || isToolCallEventType("edit", event)) && outside(dir, event.input.path)) {
        return { block: true, reason: "作業フォルダの外は書き換えない" };
      }
      if (isToolCallEventType("read", event) && shellBlock(event.input.path)) return { block: true, reason: "秘密の置き場所は読まない" };
      return undefined;
    });
  },
});

export const glm = (cfg: Config, key: () => Promise<string | undefined>): Model => ({ task, dir, prompt, run, signal, timeoutMs }) =>
  withScratch(path.join(process.env.HOME!, ".config/mise/files/agent-space"), async (env) => {
    // 作業は 1 件ずつなので、常駐の環境を借りて終わったら戻す。
    const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      const piDir = path.join(cfg.stateDir, "pi");
      const runtime = await ModelRuntime.create({ authPath: path.join(piDir, "auth.json"), modelsPath: path.join(piDir, "models.json") });
      const apiKey = await key();
      if (!apiKey) throw new Error("API の鍵が置かれていない");
      await runtime.setRuntimeApiKey(cfg.provider, apiKey);
      // 専門家 1 人の調べ物は安いモデルに、考える・作る・確かめるはふつうのモデルに。
      const name = task.role && cfg.lightModel ? cfg.lightModel : cfg.model, model = runtime.getModel(cfg.provider, name);
      if (!model) throw new Error(`pi が ${cfg.provider}/${name} を知らない`);
      const settingsManager = SettingsManager.inMemory({ defaultProjectTrust: "never", retry: { enabled: true, maxRetries: 2, baseDelayMs: 2_000 } });
      const resourceLoader = new DefaultResourceLoader({
        cwd: dir, agentDir: piDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [guard(dir)],
      });
      await resourceLoader.reload();
      const { session } = await createAgentSession({
        customTools: toolsFor({ open: opener(cfg, task, run), save: saver(task, run), review: harnessReview, recent: recentRepos, graph: graphFor(task) }), cwd: dir, agentDir: piDir, modelRuntime: runtime, model, resourceLoader,
        sessionManager: SessionManager.create(dir, path.join(cfg.stateDir, "sessions"), { id: task.requestId }), settingsManager,
      });
      const timeout = AbortSignal.timeout(timeoutMs), either = AbortSignal.any([signal, timeout]);
      const stop = () => void session.abort();
      either.addEventListener("abort", stop);
      let thrown: string | undefined;
      try {
        if (!either.aborted) await session.prompt(prompt);
      } catch (e) {
        thrown = (e as Error).message;
      } finally {
        either.removeEventListener("abort", stop);
      }
      const last = [...session.messages].reverse().find((m) => (m as { role?: string }).role === "assistant") as { stopReason?: string; errorMessage?: string } | undefined;
      const text = session.getLastAssistantText();
      session.dispose();
      const error = thrown ?? (last?.stopReason === "error" || last?.stopReason === "aborted" ? last.errorMessage ?? last.stopReason : undefined);
      return { ...(text ? { text } : {}), ...(timeout.aborted ? { timedOut: true } : error ? { error } : {}) };
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
