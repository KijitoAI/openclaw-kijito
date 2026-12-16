// Plugin config: normalization, defaults, and persona resolution.

import { DEFAULT_BASE_URL } from "./client.js";

export const PLUGIN_ID = "kijito";
export const KEY_ENV_VAR = "KIJITO_API_KEY";
export const FALLBACK_PERSONA = "openclaw-agent";
/**
 * The tag Kijito's own setup text puts on its setup records and on a current-state note (engine
 * config.SETUP_RECORD_TAG): a record the agent keeps about itself, which recall ranks below the
 * person's own memories and the onboarding steps never count as the person's first memory.
 */
export const SETUP_RECORD_TAG = "kijito-setup";

export interface KijitoPluginConfig {
  /** Resolved API key, or undefined when none is configured. Never logged. */
  apiKey?: string;
  /** Where the key came from, for status output (never the key itself). */
  apiKeySource: "config" | "secret-ref" | "env" | "none" | "unresolved-ref";
  /** A SecretRef object the host left unresolved; resolved lazily by the plugin. */
  apiKeyRef?: { source: string; provider: string; id: string };
  persona?: string;
  baseUrl: string;
  autoRecall: boolean;
  topK: number;
  minScore: number;
  maxInjectChars: number;
  recallTimeoutMs: number;
  autoCapture: boolean;
  startupOnSessionStart: boolean;
  startupMaxChars: number;
  recallInSharedConversations: boolean;
  allowUnknownAudience: boolean;
}

export const DEFAULTS = {
  autoRecall: true,
  topK: 5,
  minScore: 0,
  maxInjectChars: 1500,
  recallTimeoutMs: 2500,
  autoCapture: false,
  startupOnSessionStart: true,
  startupMaxChars: 1200,
  recallInSharedConversations: false,
  allowUnknownAudience: false,
} as const;

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): KijitoPluginConfig {
  const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;

  let apiKey: string | undefined;
  let apiKeySource: KijitoPluginConfig["apiKeySource"] = "none";
  const rawKey = c.apiKey;
  if (typeof rawKey === "string" && rawKey.trim() && !/^\$\{?[A-Z_][A-Z0-9_]*\}?$/.test(rawKey.trim())) {
    apiKey = rawKey.trim();
    apiKeySource = "config";
  } else if (rawKey && typeof rawKey === "object") {
    // A SecretRef the host did not resolve (CLI loads do not materialize plugin
    // secrets). The plugin resolves it through the SDK; it does not fall back to env.
    apiKeySource = "unresolved-ref";
  }
  const ref = apiKeySource === "unresolved-ref" ? (rawKey as KijitoPluginConfig["apiKeyRef"]) : undefined;
  if (!apiKey && !ref) {
    const fromEnv = env[KEY_ENV_VAR]?.trim();
    if (fromEnv) {
      apiKey = fromEnv;
      apiKeySource = "env";
    }
  }

  const persona = typeof c.persona === "string" && c.persona.trim() ? sanitizePersona(c.persona) : undefined;
  const baseUrl =
    typeof c.baseUrl === "string" && /^https?:\/\//.test(c.baseUrl.trim())
      ? c.baseUrl.trim().replace(/\/+$/, "")
      : DEFAULT_BASE_URL;

  return {
    apiKey,
    apiKeySource,
    ...(ref ? { apiKeyRef: ref } : {}),
    persona,
    baseUrl,
    autoRecall: bool(c.autoRecall, DEFAULTS.autoRecall),
    topK: int(c.topK, DEFAULTS.topK, 1, 20),
    minScore: num(c.minScore, DEFAULTS.minScore, 0, Number.MAX_SAFE_INTEGER),
    maxInjectChars: int(c.maxInjectChars, DEFAULTS.maxInjectChars, 200, 8000),
    recallTimeoutMs: int(c.recallTimeoutMs, DEFAULTS.recallTimeoutMs, 250, 10_000),
    autoCapture: bool(c.autoCapture, DEFAULTS.autoCapture),
    startupOnSessionStart: bool(c.startupOnSessionStart, DEFAULTS.startupOnSessionStart),
    startupMaxChars: int(c.startupMaxChars, DEFAULTS.startupMaxChars, 200, 8000),
    recallInSharedConversations: bool(c.recallInSharedConversations, DEFAULTS.recallInSharedConversations),
    allowUnknownAudience: bool(c.allowUnknownAudience, DEFAULTS.allowUnknownAudience),
  };
}

/** Kijito persona names: lower-case letters, digits, `-` and `_`, at most 64 characters. */
export function sanitizePersona(name: string): string {
  const cleaned = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 64)
    .replace(/[-_]+$/g, "");
  return cleaned || FALLBACK_PERSONA;
}

/**
 * The persona for a turn or tool call: the configured one, else the agent's
 * configured display name, else its id. OpenClaw's default agent id `main`
 * is too generic to be useful as a memory owner, so it maps to the fallback.
 */
export function resolvePersona(cfg: KijitoPluginConfig, hostConfig: unknown, agentId?: string): string {
  if (cfg.persona) return cfg.persona;
  const name = agentDisplayName(hostConfig, agentId);
  if (name) return sanitizePersona(name);
  if (agentId && agentId !== "main" && agentId !== "default") return sanitizePersona(agentId);
  return FALLBACK_PERSONA;
}

export function agentDisplayName(hostConfig: unknown, agentId?: string): string | undefined {
  if (!agentId || !hostConfig || typeof hostConfig !== "object") return undefined;
  const agents = (hostConfig as { agents?: { entries?: Record<string, unknown> } }).agents;
  const entry = agents?.entries?.[agentId] as { name?: unknown; identity?: { name?: unknown } } | undefined;
  const candidates = [entry?.identity?.name, entry?.name];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return undefined;
}

function bool(v: unknown, d: boolean): boolean {
  return typeof v === "boolean" ? v : d;
}

function int(v: unknown, d: number, min: number, max: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : d;
}

function num(v: unknown, d: number, min: number, max: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d;
}
