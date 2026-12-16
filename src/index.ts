// Kijito memory plugin for OpenClaw.
//
// Registers: the kijito_* agent tools, auto-recall before each turn (with a
// bounded catch-up on a session's first turn), the current-state system-prompt
// line, a visible "memory is off" notice when no key is configured, opt-in
// explicit-fact capture, the provider-neutral memory runtime for the memory slot,
// and the `openclaw kijito init|status` commands.

import { definePluginEntry, buildJsonPluginConfigSchema } from "openclaw/plugin-sdk/plugin-entry";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { KijitoClient, KijitoError } from "./client.js";
import { CLI_DESCRIPTOR, registerKijitoCommands } from "./cli.js";
import { PLUGIN_ID, parseConfig, resolvePersona, type KijitoPluginConfig } from "./config.js";
import { NO_KEY_NOTICE, createHooks, sessionMark, type AgentContextLike, type NoticeOutcome } from "./hooks.js";
import { createProviderRuntime } from "./memory-runtime.js";
import { redact, registerSecret } from "./redact.js";
import { CONFIG_JSON_SCHEMA } from "./schema.js";
import { SessionStartups } from "./session-startup.js";
import { TOOL_NAMES, createTools } from "./tools.js";

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "Memory (Kijito)",
  description: "Kijito memory: atomic memories recalled by meaning, correctable, kept across resets.",
  configSchema: buildJsonPluginConfigSchema(CONFIG_JSON_SCHEMA as never),
  register(api: OpenClawPluginApi) {
    register(api);
  },
});

/**
 * Resolves the API key. A key the host already resolved is used as is; a
 * SecretRef the host left unresolved (CLI loads do not materialize plugin
 * secrets) is resolved through the SDK. Never falls back from a ref to env.
 */
async function resolveApiKey(api: OpenClawPluginApi, cfg: KijitoPluginConfig): Promise<string | undefined> {
  if (cfg.apiKey) return cfg.apiKey;
  if (!cfg.apiKeyRef) return undefined;
  try {
    const mod = await import("openclaw/plugin-sdk/secret-input-runtime");
    const res = await mod.resolveConfiguredSecretInputString({
      config: api.config,
      env: process.env,
      value: cfg.apiKeyRef,
      path: `plugins.entries.${PLUGIN_ID}.config.apiKey`,
    });
    const value = typeof res.value === "string" ? res.value.trim() : "";
    if (!value) {
      api.logger.warn(redact(`kijito: the apiKey SecretRef did not resolve${res.unresolvedRefReason ? ` (${res.unresolvedRefReason})` : ""}`));
      return undefined;
    }
    registerSecret(value);
    cfg.apiKey = value;
    cfg.apiKeySource = "secret-ref";
    return value;
  } catch (err) {
    api.logger.warn(redact(`kijito: could not resolve the apiKey SecretRef: ${err instanceof Error ? err.message : String(err)}`));
    return undefined;
  }
}

export function register(api: OpenClawPluginApi): void {
  const cfg = parseConfig(api.pluginConfig);
  const warn = (line: string) => api.logger.warn(redact(line));
  const debug = (line: string) => (api.logger.debug ?? (() => {}))(redact(line));

  let keyPromise: Promise<string | undefined> | undefined;
  const apiKey = () => (keyPromise ??= resolveApiKey(api, cfg));
  let cachedClient: KijitoClient | undefined;
  const client = async (): Promise<KijitoClient | undefined> => {
    const key = await apiKey();
    if (!key) return undefined;
    cachedClient ??= new KijitoClient({ baseUrl: cfg.baseUrl, apiKey: key });
    return cachedClient;
  };
  const persona = (agentId?: string) => resolvePersona(cfg, api.config, agentId);

  const mode = api.registrationMode;

  // CLI commands exist in every mode that can run them, including before a key exists.
  if (mode !== "memory-backend") {
    api.registerCli(
      ({ program }) => {
        registerKijitoCommands(program as never, {
          pluginConfig: async () => {
            await apiKey();
            return cfg;
          },
          hostConfig: () => api.config,
          stateDir: () => api.runtime.state.resolveStateDir(),
          defaultAgentId: async () => {
            try {
              const mod = await import("openclaw/plugin-sdk/agent-scope-runtime");
              return mod.resolveDefaultAgentId(api.config);
            } catch {
              return undefined;
            }
          },
          mutateConfig: async (mutate) => {
            await api.runtime.config.mutateConfigFile({
              base: "source",
              afterWrite: { mode: "auto" },
              mutate: (draft) => {
                mutate(draft as never);
              },
            });
          },
        });
      },
      { descriptors: [CLI_DESCRIPTOR] },
    );
  }
  if (mode === "cli-metadata") return;

  // The memory slot: host consumers read Kijito through the provider-neutral runtime.
  api.registerMemoryCapability({
    providerRuntime: createProviderRuntime({ cfg, client, persona }),
    recallToolNames: ["kijito_recall"],
  });
  if (mode === "memory-backend") return;

  // Each session's one kijito_startup: the catch-up runs it, and kijito_update reads the note from it.
  const sessions = new SessionStartups();

  api.registerTool(
    (ctx) =>
      createTools({
        client: async () => {
          const c = await client();
          if (!c) throw new KijitoError("no_key", "No Kijito API key is configured. Run `openclaw kijito init`.");
          return c;
        },
        persona: () => persona(ctx.agentId),
        log: warn,
        // Trusted host context for this call; checked again on every execution.
        caller: {
          agentId: ctx.agentId,
          memoryAudience: ctx.memoryAudience,
          senderIsOwner: ctx.senderIsOwner,
          assertMemoryAudienceCurrent: ctx.assertMemoryAudienceCurrent,
          // OpenClaw's tool-plugin docs: re-check the invocation before each effect across awaits.
          assertInvocationCurrent: ctx.assertInvocationCurrent,
        },
        policy: cfg,
        sessions,
        session: sessionMark(ctx),
      }),
    { names: [...TOOL_NAMES], workspaceAccess: false },
  );

  const hooks = createHooks({ cfg, client, persona, log: warn, sessions, notifyNoKey: (ctx, opts) => postNoKeyNotice(api, ctx, opts) });
  // Covers the recall deadline, or the no-key notice's 2 s deadline, plus margin.
  const hookTimeoutMs = Math.max(cfg.recallTimeoutMs, 2500) + 1500;
  // Always registered: besides auto-recall and the catch-up, it adds the current-state line and,
  // with no key, shows the person that memory is off.
  api.on("before_prompt_build", (event, ctx) => hooks.beforePromptBuild(event, ctx), { timeoutMs: hookTimeoutMs });
  // With no key, also posts the "memory is off" notice when a session starts (no conversation access needed).
  api.on("session_start", (event, ctx) => hooks.sessionStart(event, ctx), { timeoutMs: 4000 });
  if (cfg.autoCapture) {
    api.on("agent_end", (event, ctx) => hooks.agentEnd(event, ctx), { timeoutMs: cfg.recallTimeoutMs * 4 });
  }

  debug(
    `kijito: registered (persona ${cfg.persona ?? "from agent name"}, autoRecall ${cfg.autoRecall}, ` +
      `autoCapture ${cfg.autoCapture}, key ${cfg.apiKeySource})`,
  );
}

/**
 * Shows NO_KEY_NOTICE in the session through OpenClaw's session-notice API: every client shows the
 * text and the model never sees it. With deliver, a deliverable channel (a direct chat) receives it too.
 * One idempotency key per session id, so posting again (session start, then the first turn) keeps one row.
 * "unsupported" when this host or turn has no notice API or no session to post to.
 */
export async function postNoKeyNotice(
  api: OpenClawPluginApi,
  ctx: AgentContextLike,
  opts: { deliver: boolean } = { deliver: true },
): Promise<NoticeOutcome> {
  const system = (api.runtime as { system?: Partial<OpenClawPluginApi["runtime"]["system"]> } | undefined)?.system;
  if (!ctx.agentId || !ctx.sessionKey || typeof system?.captureSessionGeneration !== "function" || typeof system.postSessionNotice !== "function") {
    return "unsupported";
  }
  const generation = await system.captureSessionGeneration({ agentId: ctx.agentId, sessionKey: ctx.sessionKey });
  if (!generation) return "unsupported";
  const result = await system.postSessionNotice({
    generation,
    notice: { type: "no-key", text: NO_KEY_NOTICE, data: {} },
    idempotencyKey: `kijito-no-key:${generation.sessionId}`,
    ...(opts.deliver ? { deliver: {} } : {}),
  });
  if (result.status === "posted") return "posted";
  if (result.status === "skipped") return "skipped";
  api.logger.warn(redact(`kijito: could not show the "memory is off" notice (${result.stage})`));
  return "failed";
}
