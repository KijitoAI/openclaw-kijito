// Turn hooks: auto-recall before each turn, a bounded catch-up on the first turn
// of a session, one system-prompt line about the current-state note, a visible
// "memory is off" note when no key is configured, and opt-in capture of facts the
// user explicitly asks to remember.
//
// Everything here fails open: if Kijito is slow or down, the turn goes ahead
// without memory and one line is logged.

import type { KijitoClient, RecallItem } from "./client.js";
import type { KijitoPluginConfig } from "./config.js";
import { buildRecallBlock, buildStartupBlock } from "./format.js";
import { decide } from "./policy.js";
import { redact } from "./redact.js";
import { SessionStartups } from "./session-startup.js";

/** The system-prompt line that asks the agent to keep its current-state note current (owner turns only). */
export const STATE_NOTE_LINE =
  "Kijito memory: keep one current-state note with the work in progress and the next step. " +
  "When either changes, save it with kijito_update; the next session's catch-up shows it first.";

/** What the person sees, once per session, when no Kijito key is configured. Contains nothing secret. */
export const NO_KEY_NOTICE = "Kijito memory is off: run `openclaw kijito init` to turn it on.";

/** Used only when the host cannot show NO_KEY_NOTICE itself: the agent says it instead. */
export const NO_KEY_AGENT_LINE =
  "Kijito memory is off for this agent because no API key is configured. In your first reply of this session, " +
  "tell the person in one sentence: \"Kijito memory is off: run `openclaw kijito init` to turn it on.\"";

/** How posting the no-key notice went: shown, the session ended first, or not shown (fall back to the agent). */
export type NoticeOutcome = "posted" | "skipped" | "failed" | "unsupported";

export interface HookDeps {
  cfg: KijitoPluginConfig;
  client: () => Promise<KijitoClient | undefined>;
  persona: (agentId?: string) => string;
  log: (line: string) => void;
  now?: () => number;
  /**
   * Shows NO_KEY_NOTICE in the session through the host (never to the model). With deliver, a session
   * whose channel can deliver (a direct chat) also receives it; without, it stays in the transcript.
   */
  notifyNoKey?: (ctx: AgentContextLike, opts: { deliver: boolean }) => Promise<NoticeOutcome>;
  /** Each session's one kijito_startup, shared with the tools (kijito_update reads the note from it). */
  sessions?: SessionStartups;
}

export interface PromptBuildResult {
  prependContext?: string;
  appendSystemContext?: string;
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
  memoryAudience?: { kind: string; agentId?: string };
  assertMemoryAudienceCurrent?: () => void;
  hookInvocation?: { assertActive?: () => void };
  /** Tool names the model can call this turn, when the host says (OpenClaw documents it on agent_end). */
  toolNames?: readonly string[];
}

const MAX_QUERY_CHARS = 1000;
const MAX_TRACKED_SESSIONS = 500;
const STARTUP_FETCH_TIMEOUT_MS = 8000;
const NOTICE_TIMEOUT_MS = 2000;

export function createHooks(deps: HookDeps) {
  const { cfg } = deps;
  const sessions = deps.sessions ?? new SessionStartups();
  /** Sessions (by persona and sessionMark) whose first authorized turn already happened. */
  const startedSessions = new Set<string>();
  /** Sessions already told that memory is off. */
  const noticedSessions = new Set<string>();
  let warnedNoKey = false;

  const remember = (set: Set<string>, key: string) => {
    set.add(key);
    if (set.size > MAX_TRACKED_SESSIONS) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  };

  /** Startup outcome: the text, or the reason it is missing, or (for one turn) that it is not back yet. */
  type StartupOutcome = { text?: string; error?: string; late?: boolean };
  /**
   * Catch-ups started by a session's first authorized turn and not shown yet because they came back
   * after that turn's deadline: shown on the session's next turn instead (one startup, never a second).
   */
  const lateCatchUps = new Map<string, Promise<StartupOutcome>>();
  const keepLate = (key: string, p: Promise<StartupOutcome>) => {
    lateCatchUps.set(key, p);
    if (lateCatchUps.size > MAX_TRACKED_SESSIONS) {
      const oldest = lateCatchUps.keys().next().value;
      if (oldest !== undefined) lateCatchUps.delete(oldest);
    }
  };
  // Fetched on a session's first authorized turn, in parallel with recall (never before the turn's
  // audience is known, so no private memory is read for an unauthorized caller). It is the session's
  // one kijito_startup: kijito_update reads the current-state note from it instead of calling again.
  const fetchStartup = (client: KijitoClient, persona: string, key: string): Promise<StartupOutcome> =>
    sessions
      .ensure(key, () => client.startup(persona, { timeoutMs: STARTUP_FETCH_TIMEOUT_MS }))
      .then((out) => (out.ok ? { text: out.text } : { error: redact(out.error instanceof Error ? out.error.message : out.error) }));

  /**
   * No key: tell the person once per session, on a turn they started. The notice holds no memory and
   * nothing secret. In the owner's private conversation it is also delivered to the chat's channel,
   * and if the host cannot show it the agent is asked to say it. Where OpenClaw could not say who is
   * listening, it is posted to the session's transcript only; in a group, or to someone other than
   * the owner (who cannot run init anyway), nothing is shown.
   */
  const noKeyTurn = async (ctx: AgentContextLike): Promise<PromptBuildResult | undefined> => {
    // Heartbeats, cron runs, memory flushes and other host-started runs have no person to tell.
    if (ctx.trigger && ctx.trigger !== "user") return undefined;
    const session = sessionMark(ctx);
    if (!session || noticedSessions.has(session)) return undefined;
    if (ctx.memoryAudience?.kind === "conversation") return undefined;
    const ownerPrivate = ctx.memoryAudience?.kind === "owner-private";
    remember(noticedSessions, session);
    const outcome: NoticeOutcome | "timeout" = deps.notifyNoKey
      ? await withDeadline<NoticeOutcome | "timeout">(
          deps.notifyNoKey(ctx, { deliver: ownerPrivate }).catch((): NoticeOutcome => "failed"),
          NOTICE_TIMEOUT_MS,
          "timeout",
        )
      : "unsupported";
    // A notice still in flight may yet be shown; asking the agent too could say it twice.
    if (outcome === "posted" || outcome === "skipped" || outcome === "timeout") return undefined;
    return ownerPrivate ? { appendSystemContext: NO_KEY_AGENT_LINE } : undefined;
  };

  /**
   * Session start, no key: post the notice to the new session's transcript, where the person's client
   * shows it. Not delivered to a channel: who is in this session is not known yet, so nothing is sent
   * into a group. This hook needs no conversation access, so it also works where OpenClaw does not let
   * the turn hooks run (before `init` on hosts that do not record that access at install). The first
   * turn posts again with the same key: OpenClaw keeps one row and, in a direct chat, delivers it.
   */
  const sessionStart = async (
    event: { sessionId?: string; sessionKey?: string },
    ctx: { agentId?: string; sessionId?: string; sessionKey?: string },
  ): Promise<void> => {
    if (!deps.notifyNoKey || (await deps.client())) return;
    const target: AgentContextLike = {
      agentId: ctx.agentId,
      sessionId: ctx.sessionId ?? event.sessionId,
      sessionKey: ctx.sessionKey ?? event.sessionKey,
    };
    await withDeadline<NoticeOutcome | "timeout">(
      deps.notifyNoKey(target, { deliver: false }).catch((): NoticeOutcome => "failed"),
      NOTICE_TIMEOUT_MS,
      "timeout",
    );
  };

  /**
   * The current-state line, decided at the moment it is returned: only where the agent may write (the
   * owner's private conversation), and only when kijito_update is among the turn's tools if the host
   * says which tools those are.
   */
  const stateLineFor = (ctx: AgentContextLike): string | undefined => {
    if (!decide("write", ctx, cfg).allowed) return undefined;
    if (Array.isArray(ctx.toolNames) && !ctx.toolNames.includes("kijito_update")) return undefined;
    return STATE_NOTE_LINE;
  };

  const beforePromptBuild = async (event: PromptBuildEvent, ctx: AgentContextLike): Promise<PromptBuildResult | undefined> => {
    const client = await deps.client();
    if (!client) {
      if (!warnedNoKey) {
        warnedNoKey = true;
        deps.log("kijito: no API key configured; memory is off until `openclaw kijito init` runs");
      }
      return noKeyTurn(ctx);
    }
    if (ctx.trigger === "heartbeat") return undefined;
    // Same policy as the tools and the memory runtime, from the host-stamped hook context.
    if (!decide("read", ctx, cfg).allowed) return undefined;
    if (!cfg.autoRecall && !cfg.startupOnSessionStart) {
      const line = stateLineFor(ctx);
      return line ? { appendSystemContext: line } : undefined;
    }

    const persona = deps.persona(ctx.agentId);
    const session = sessionMark(ctx);
    const deadline = cfg.recallTimeoutMs;

    const key = session ? SessionStartups.key(persona, session) : undefined;
    // A catch-up that missed an earlier turn's deadline is waited for (and shown) on this one.
    let startupP: Promise<StartupOutcome> | undefined = key ? lateCatchUps.get(key) : undefined;
    if (!startupP && cfg.startupOnSessionStart && key && !startedSessions.has(key)) {
      remember(startedSessions, key);
      // kijito_update may already have run this session's startup (before its first authorized turn):
      // then there is no second call, and no catch-up block.
      if (!sessions.started(key)) {
        startupP = fetchStartup(client, persona, key);
        keepLate(key, startupP);
      }
    }

    const query = cfg.autoRecall ? pickQuery(event) : undefined;
    const recallP: Promise<{ items?: RecallItem[]; error?: string }> | undefined = query
      ? client
          .recall({ query, persona, limit: cfg.topK }, { timeoutMs: deadline })
          .then((items) => ({ items }))
          .catch((err) => ({ error: redact(err instanceof Error ? err.message : err) }))
      : undefined;

    const [startup, recall] = await Promise.all([
      startupP ? withDeadline<StartupOutcome>(startupP, deadline, { late: true }) : undefined,
      recallP,
    ]);
    // Back (shown below, or failed): never again in this session. Late: kept for the next turn.
    if (key && startup && !startup.late) lateCatchUps.delete(key);
    const startupText = startup?.text;
    const items = recall?.items;

    // One log line per turn, whatever failed.
    const failures = [
      recall?.error && `recall: ${recall.error}`,
      startup?.error && `catch-up: ${startup.error}`,
      startup?.late && `catch-up: not ready within ${deadline} ms (shown on the next turn)`,
    ].filter(Boolean);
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
    // Everything below is decided again after the awaited I/O: the turn may have ended, or the audience
    // changed while Kijito answered. Never add memory, or the current-state line, to a turn that lost access.
    try {
      ctx.hookInvocation?.assertActive?.();
    } catch {
      return undefined;
    }
    if (!decide("read", ctx, cfg).allowed) return undefined;
    const stateLine = stateLineFor(ctx);
    if (blocks.length === 0) return stateLine ? { appendSystemContext: stateLine } : undefined;
    return { prependContext: blocks.join("\n\n"), ...(stateLine ? { appendSystemContext: stateLine } : {}) };
  };

  const agentEnd = async (
    event: { success?: boolean; messages?: unknown[] },
    ctx: AgentContextLike,
  ): Promise<void> => {
    if (!cfg.autoCapture || !event.success) return;
    // Capture writes memory: owner only.
    if (!decide("write", ctx, cfg).allowed) return;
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

  return { beforePromptBuild, sessionStart, agentEnd };
}

/**
 * Which session a turn belongs to, for "first turn of a session". The session id comes first: `/new` and
 * resets start a new session id under the same session key, and that new session gets its own catch-up.
 */
export function sessionMark(ctx: AgentContextLike): string | undefined {
  return ctx.sessionId ?? ctx.sessionKey;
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
