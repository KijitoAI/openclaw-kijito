// Turn hooks: auto-recall before each turn, a bounded catch-up on the first turn
// of a session, and opt-in capture of facts the user explicitly asks to remember.
//
// Everything here fails open: if Kijito is slow or down, the turn goes ahead
// without memory and one line is logged.

import type { KijitoClient, RecallItem } from "./client.js";
import type { KijitoPluginConfig } from "./config.js";
import { buildRecallBlock, buildStartupBlock } from "./format.js";
import { redact } from "./redact.js";

export interface HookDeps {
  cfg: KijitoPluginConfig;
  client: () => Promise<KijitoClient | undefined>;
  persona: (agentId?: string) => string;
  log: (line: string) => void;
  now?: () => number;
}

export interface PromptBuildEvent {
  prompt?: string;
  currentUserMessage?: string;
  messages?: unknown[];
}

export interface AgentContextLike {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  trigger?: string;
  memoryAudience?: { kind: string };
  hookInvocation?: { assertActive?: () => void };
}

const MAX_QUERY_CHARS = 1000;
const MAX_TRACKED_SESSIONS = 500;
const STARTUP_FETCH_TIMEOUT_MS = 8000;

export function createHooks(deps: HookDeps) {
  const { cfg } = deps;
  /** Catch-up text per session, fetched at session start, consumed by the first turn. */
  const startupBySession = new Map<string, Promise<{ text?: string; error?: string }>>();
  /** Sessions whose first turn already happened. */
  const startedSessions = new Set<string>();
  let warnedNoKey = false;

  const remember = (set: Set<string>, key: string) => {
    set.add(key);
    if (set.size > MAX_TRACKED_SESSIONS) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  };

  /** Startup outcome: the text, or the reason it is missing. Never rejects. */
  type StartupOutcome = { text?: string; error?: string };
  const fetchStartup = (sessionKey: string, persona: string): Promise<StartupOutcome> => {
    const p: Promise<StartupOutcome> = deps
      .client()
      .then(async (client) => (client ? { text: await client.startup(persona, { timeoutMs: STARTUP_FETCH_TIMEOUT_MS }) } : {}))
      .catch((err) => ({ error: redact(err instanceof Error ? err.message : err) }));
    startupBySession.set(sessionKey, p);
    if (startupBySession.size > MAX_TRACKED_SESSIONS) {
      const oldest = startupBySession.keys().next().value;
      if (oldest !== undefined) startupBySession.delete(oldest);
    }
    return p;
  };

  const sessionStart = async (
    event: { sessionId?: string; sessionKey?: string },
    ctx: { agentId?: string; sessionKey?: string; sessionId?: string },
  ): Promise<void> => {
    if (!cfg.startupOnSessionStart || !(await deps.client())) return;
    const key = event.sessionKey ?? ctx.sessionKey ?? event.sessionId ?? ctx.sessionId;
    if (!key || startupBySession.has(key)) return;
    void fetchStartup(key, deps.persona(ctx.agentId));
  };

  const beforePromptBuild = async (
    event: PromptBuildEvent,
    ctx: AgentContextLike,
  ): Promise<{ prependContext: string } | undefined> => {
    if (!cfg.autoRecall && !cfg.startupOnSessionStart) return undefined;
    const client = await deps.client();
    if (!client) {
      if (!warnedNoKey) {
        warnedNoKey = true;
        deps.log("kijito: no API key configured; memory is off until `openclaw kijito init` runs");
      }
      return undefined;
    }
    if (ctx.trigger === "heartbeat") return undefined;
    if (ctx.memoryAudience?.kind === "conversation" && !cfg.recallInSharedConversations) return undefined;

    const persona = deps.persona(ctx.agentId);
    const sessionKey = ctx.sessionKey ?? ctx.sessionId;
    const deadline = cfg.recallTimeoutMs;

    let startupP: Promise<StartupOutcome> | undefined;
    if (cfg.startupOnSessionStart && sessionKey && !startedSessions.has(sessionKey)) {
      remember(startedSessions, sessionKey);
      startupP = startupBySession.get(sessionKey) ?? fetchStartup(sessionKey, persona);
      startupBySession.delete(sessionKey);
    }

    const query = cfg.autoRecall ? pickQuery(event) : undefined;
    const recallP: Promise<{ items?: RecallItem[]; error?: string }> | undefined = query
      ? client
          .recall({ query, persona, limit: cfg.topK }, { timeoutMs: deadline })
          .then((items) => ({ items }))
          .catch((err) => ({ error: redact(err instanceof Error ? err.message : err) }))
      : undefined;

    const [startup, recall] = await Promise.all([
      startupP ? withDeadline(startupP, deadline, { error: `catch-up not ready within ${deadline} ms` }) : undefined,
      recallP,
    ]);
    const startupText = startup?.text;
    const items = recall?.items;

    // One log line per turn, whatever failed.
    const failures = [recall?.error && `recall: ${recall.error}`, startup?.error && `catch-up: ${startup.error}`].filter(Boolean);
    if (failures.length) deps.log(`kijito: auto-recall skipped for this turn (${failures.join("; ")})`);

    const blocks: string[] = [];
    if (startupText) {
      const b = buildStartupBlock(startupText, cfg.startupMaxChars);
      if (b) blocks.push(b);
    }
    if (items && items.length) {
      const b = buildRecallBlock(items, {
        topK: cfg.topK,
        minScore: cfg.minScore,
        budget: cfg.maxInjectChars,
        persona,
      });
      if (b) blocks.push(b);
    }
    if (blocks.length === 0) return undefined;
    try {
      ctx.hookInvocation?.assertActive?.();
    } catch {
      return undefined;
    }
    return { prependContext: blocks.join("\n\n") };
  };

  const agentEnd = async (
    event: { success?: boolean; messages?: unknown[] },
    ctx: AgentContextLike,
  ): Promise<void> => {
    if (!cfg.autoCapture || !event.success) return;
    if (ctx.memoryAudience?.kind === "conversation" && !cfg.recallInSharedConversations) return;
    const client = await deps.client();
    if (!client) return;
    const userText = lastUserText(event.messages ?? []);
    if (!userText) return;
    const facts = extractExplicitFacts(userText);
    if (facts.length === 0) return;
    const persona = deps.persona(ctx.agentId);
    for (const fact of facts) {
      try {
        await client.remember(
          { content: `The user asked me to remember: ${fact}`, persona, importance: 0.6, idempotent: true, tags: ["openclaw-auto-capture"] },
          { timeoutMs: cfg.recallTimeoutMs * 2 },
        );
      } catch (err) {
        deps.log(`kijito: auto-capture skipped (${redact(err instanceof Error ? err.message : err)})`);
        return;
      }
    }
    deps.log(`kijito: auto-capture saved ${facts.length} explicit fact${facts.length === 1 ? "" : "s"}`);
  };

  return { sessionStart, beforePromptBuild, agentEnd };
}

/** The user's current request, cleaned and bounded. Undefined when there is none. */
export function pickQuery(event: PromptBuildEvent): string | undefined {
  let text: string | undefined;
  if (typeof event.currentUserMessage === "string") {
    text = event.currentUserMessage;
  } else if (typeof event.prompt === "string") {
    text = event.prompt;
  }
  if (!text) return undefined;
  text = text
    .replace(/Sender\s*\(untrusted metadata\):\s*```json[\s\S]*?```\s*/gi, "")
    .replace(/<kijito-[a-z-]+>[\s\S]*?<\/kijito-[a-z-]+>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length < 3) return undefined;
  return text.length > MAX_QUERY_CHARS ? text.slice(0, MAX_QUERY_CHARS) : text;
}

async function withDeadline<T>(p: Promise<T>, ms: number, onLate: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onLate), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === "object" && (c as { type?: unknown }).type === "text" ? String((c as { text?: unknown }).text ?? "") : ""))
      .join("\n");
  }
  return "";
}

export function lastUserText(messages: unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; content?: unknown } | undefined;
    if (m && m.role === "user") {
      const t = textOf(m.content).trim();
      if (t) return t;
    }
  }
  return undefined;
}

const SECRETISH = /(sk-[A-Za-z0-9]{8,}|kjt_|kjc_|api[_ -]?key|password|passwd|secret|token|bearer\s)/i;

/**
 * Facts the user explicitly asked to remember ("remember that X", "please remember: X").
 * At most three, each at most 280 characters. Anything that looks like a credential is skipped.
 */
export function extractExplicitFacts(text: string): string[] {
  const out: string[] = [];
  const re = /\b(?:please\s+)?remember(?:\s+that|\s*:)\s+([^\n]{8,400}?)(?=(?:[.!?](?:\s|$))|\n|$)/gi;
  for (const m of text.matchAll(re)) {
    const fact = (m[1] ?? "").trim().replace(/\s+/g, " ");
    if (fact.length < 8 || SECRETISH.test(fact)) continue;
    const clipped = fact.length > 280 ? `${fact.slice(0, 279)}…` : fact;
    if (!out.includes(clipped)) out.push(clipped);
    if (out.length >= 3) break;
  }
  return out;
}
