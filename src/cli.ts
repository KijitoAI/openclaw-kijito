// `openclaw kijito ...` commands.

import { KijitoClient, KijitoError } from "./client.js";
import { PLUGIN_ID, resolvePersona, type KijitoPluginConfig } from "./config.js";
import { runInit, type ConfigDraft } from "./init.js";
import { redact } from "./redact.js";

/** The slice of commander's Command this module uses. */
interface CommandLike {
  command(name: string): CommandLike;
  description(text: string): CommandLike;
  option(flags: string, description?: string): CommandLike;
  action(fn: (...args: any[]) => unknown): CommandLike;
}

export interface CliDeps {
  /** Plugin config with the API key resolved (a SecretRef is resolved first). */
  pluginConfig: () => Promise<KijitoPluginConfig>;
  hostConfig: () => unknown;
  stateDir: () => string;
  defaultAgentId: () => Promise<string | undefined>;
  mutateConfig: (mutate: (draft: ConfigDraft) => void) => Promise<void>;
}

export const CLI_DESCRIPTOR = {
  name: "kijito",
  description: "Set up and check Kijito memory",
  hasSubcommands: true,
} as const;

export function registerKijitoCommands(program: CommandLike, deps: CliDeps): void {
  const root = program.command("kijito").description("Kijito memory: set up and check the connection");

  root
    .command("init")
    .description(
      "Connect this agent to Kijito. With no key configured, signs the agent up and prints a claim link for its person; with a key, verifies it. Then saves one memory and recalls it to check that memory works.",
    )
    .option("--name <name>", "Agent name shown to the person (default: the agent's name)")
    .option("--email <email>", "Also email the claim link to this address")
    .option("--base-url <url>", "Kijito API URL (default: https://api.kijito.ai)")
    .option("--json", "Machine-readable output")
    .action(async (opts: { name?: string; email?: string; baseUrl?: string; json?: boolean }) => {
      const result = await runInit(opts, {
        pluginConfig: await deps.pluginConfig(),
        hostConfig: deps.hostConfig(),
        stateDir: deps.stateDir(),
        defaultAgentId: await deps.defaultAgentId(),
        mutateConfig: deps.mutateConfig,
        out: (line) => process.stdout.write(`${line}\n`),
        err: (line) => process.stderr.write(`${line}\n`),
      });
      if (result.exitCode !== 0) process.exitCode = result.exitCode;
    });

  root
    .command("status")
    .description("Show whether Kijito memory is configured and whether its key works")
    .option("--json", "Machine-readable output")
    .action(async (opts: { json?: boolean }) => {
      const cfg = await deps.pluginConfig();
      const host = deps.hostConfig() as { plugins?: { slots?: { memory?: string } } } | undefined;
      const selected = host?.plugins?.slots?.memory === PLUGIN_ID;
      const persona = resolvePersona(cfg, host, await deps.defaultAgentId());
      let key: "missing" | "works" | "refused" | "unreachable" = "missing";
      let detail: string | undefined;
      if (cfg.apiKey) {
        try {
          await new KijitoClient({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, timeoutMs: 8000 }).verifyKey();
          key = "works";
        } catch (err) {
          key = err instanceof KijitoError && (err.status === 401 || err.status === 403) ? "refused" : "unreachable";
          detail = redact(err instanceof Error ? err.message : String(err));
        }
      }
      const report = {
        memorySlotSelected: selected,
        keySource: cfg.apiKeySource,
        key,
        persona,
        baseUrl: cfg.baseUrl,
        autoRecall: cfg.autoRecall,
        autoCapture: cfg.autoCapture,
        ...(detail ? { detail } : {}),
      };
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(report)}\n`);
      } else {
        process.stdout.write(
          [
            `Memory slot: ${selected ? "kijito" : `${host?.plugins?.slots?.memory ?? "memory-core"} (not kijito)`}`,
            `API key: ${key}${cfg.apiKeySource !== "none" ? ` (from ${cfg.apiKeySource})` : ""}`,
            `Persona: ${persona}`,
            `Kijito URL: ${cfg.baseUrl}`,
            `Auto-recall: ${cfg.autoRecall ? "on" : "off"}; auto-capture: ${cfg.autoCapture ? "on" : "off"}`,
            ...(detail ? [`Detail: ${detail}`] : []),
          ].join("\n") + "\n",
        );
      }
      if (key !== "works" || !selected) process.exitCode = 1;
    });
}
