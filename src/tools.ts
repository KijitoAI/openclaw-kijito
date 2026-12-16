// Agent tools. Descriptions describe what each tool does; they do not tell the
// model how to behave (a directory review rule for tool text).

import { KijitoClient, KijitoError, firstMemoryId } from "./client.js";
import { formatRecallForTool, isValidId, untrustedToolText } from "./format.js";
import { PolicyDenied, decide, recheck, type Access, type PolicyConfig, type TrustedCallerContext } from "./policy.js";
import { redact } from "./redact.js";

export const TOOL_NAMES = [
  "kijito_remember",
  "kijito_recall",
  "kijito_get",
  "kijito_correct",
  "kijito_fade",
  "kijito_startup",
  "kijito_update",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export interface ToolResult {
  content: { type: "text"; text: string }[];
  details: Record<string, unknown>;
}

export interface KijitoTool {
  name: ToolName;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (toolCallId: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult>;
}

export interface ToolDeps {
  /** Returns a client for the current call; rejects with a no_key KijitoError when unconfigured. */
  client: () => Promise<KijitoClient>;
  persona: () => string;
  log: (line: string) => void;
  timeoutMs?: number;
  /** Trusted host context of the call (the registerTool factory's ctx), never tool arguments. */
  caller: TrustedCallerContext;
  /** Operator policy switches from plugin config. */
  policy: PolicyConfig;
}

/** Reads private memory or changes it. Every tool is one or the other. */
export const TOOL_ACCESS: Record<ToolName, Access> = {
  kijito_remember: "write",
  kijito_recall: "read",
  kijito_get: "read",
  kijito_correct: "write",
  kijito_fade: "write",
  kijito_startup: "read",
  kijito_update: "write",
};

const ID_SCHEMA = {
  type: "string",
  pattern: "^\\d{1,19}$",
  description: "Memory id, as shown in brackets in recall results, e.g. \"1234\".",
};

export function createTools(deps: ToolDeps): KijitoTool[] {
  const timeoutMs = deps.timeoutMs ?? 15_000;

  const wrap =
    (name: ToolName, run: (p: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResult>) =>
    async (_id: string, params: unknown, signal?: AbortSignal): Promise<ToolResult> => {
      const p = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
      const access = TOOL_ACCESS[name];
      // Enforced on every execution, from the host-stamped caller context only.
      const decision = decide(access, deps.caller, deps.policy);
      if (!decision.allowed) return denied(name, decision.reason, decision.message);
      try {
        const result = await run(p, signal);
        // The audience can change while the request is in flight; re-check before returning data.
        recheck(access, deps.caller, deps.policy);
        return result;
      } catch (err) {
        if (err instanceof PolicyDenied) return denied(name, err.reason, err.message);
        const message = err instanceof KijitoError ? err.message : `Unexpected error: ${redact(err)}`;
        deps.log(`kijito: ${name} failed: ${redact(message)}`);
        return {
          content: [{ type: "text", text: `${name} did not complete. ${redact(message)}` }],
          details: {
            ok: false,
            error: redact(message),
            ...(err instanceof KijitoError ? { kind: err.kind, status: err.status } : {}),
          },
        };
      }
    };

  const denied = (name: ToolName, reason: string, message: string): ToolResult => {
    deps.log(`kijito: ${name} refused (${reason})`);
    return {
      content: [{ type: "text", text: `${name} was not run. ${message}` }],
      details: { ok: false, denied: true, reason },
    };
  };

  const text = (t: string, details: Record<string, unknown> = {}): ToolResult => ({
    content: [{ type: "text", text: t }],
    details: { ok: true, ...details },
  });

  return [
    {
      name: "kijito_remember",
      label: "Kijito: remember",
      description:
        "Saves one memory to Kijito, this agent's durable memory, and returns its id. " +
        "A memory holds one atomic idea (a decision, a fact, a preference, or where work stopped) " +
        "and can be recalled by meaning in later sessions, after a reset. " +
        "Importance runs from 0 to 1: about 0.5 is ordinary useful context; 0.85 and above never fades with time.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["content"],
        properties: {
          content: {
            type: "string",
            minLength: 1,
            maxLength: 65536,
            description: "The memory text: one idea, with the key words first.",
          },
          importance: { type: "number", minimum: 0, maximum: 1, description: "0 to 1; default set by Kijito." },
        },
      },
      execute: wrap("kijito_remember", async (p, signal) => {
        const content = requireString(p, "content");
        const importance = optionalNumber(p, "importance", 0, 1);
        const result = await (await deps.client())
          .remember({ content, importance, persona: deps.persona() }, { timeoutMs, signal });
        return text(untrustedToolText("reply", result), { id: firstMemoryId(result) });
      }),
    },
    {
      name: "kijito_recall",
      label: "Kijito: recall",
      description:
        "Searches Kijito memory by meaning and returns the closest memories with their ids. " +
        "A memory that was corrected is replaced by its correction. Long memories may be shortened; " +
        "kijito_get returns the full text.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: {
          query: { type: "string", minLength: 1, maxLength: 2000, description: "What to look for, in plain words." },
          limit: { type: "integer", minimum: 1, maximum: 20, description: "Most results to return (default 5)." },
        },
      },
      execute: wrap("kijito_recall", async (p, signal) => {
        const query = requireString(p, "query");
        const limit = optionalNumber(p, "limit", 1, 20);
        const items = await (await deps.client())
          .recall({ query, limit: limit ? Math.round(limit) : 5, persona: deps.persona() }, { timeoutMs, signal });
        return text(untrustedToolText("recall results", formatRecallForTool(items)), { count: items.length, ids: items.filter((i) => isValidId(i.id)).map((i) => String(i.id)) });
      }),
    },
    {
      name: "kijito_get",
      label: "Kijito: get",
      description: "Returns the full text and record of one Kijito memory by id.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: ID_SCHEMA },
      },
      execute: wrap("kijito_get", async (p, signal) => {
        const id = requireId(p);
        return text(untrustedToolText(`memory ${id}`, await (await deps.client()).get(id, deps.persona(), { timeoutMs, signal })), { id });
      }),
    },
    {
      name: "kijito_correct",
      label: "Kijito: correct",
      description:
        "Corrects a Kijito memory that turned out wrong: the old memory is retired as believed-false " +
        "and kept for the record, and the corrected text is saved linked to it, so later recalls " +
        "return the correction instead of the old memory. Returns the new memory's id.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["id", "content"],
        properties: {
          id: ID_SCHEMA,
          content: { type: "string", minLength: 1, maxLength: 65536, description: "The corrected memory text." },
        },
      },
      execute: wrap("kijito_correct", async (p, signal) => {
        const id = requireId(p);
        const content = requireString(p, "content");
        const result = await (await deps.client()).correct(id, { content, persona: deps.persona() }, { timeoutMs, signal });
        return text(untrustedToolText("reply", result), { corrected: id, id: firstMemoryId(result.replace(`[${id}]`, "")) });
      }),
    },
    {
      name: "kijito_fade",
      label: "Kijito: fade",
      description:
        "Fades a Kijito memory that no longer matters: it leaves recall without being marked false, " +
        "and it can be recovered later.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: { id: ID_SCHEMA },
      },
      execute: wrap("kijito_fade", async (p, signal) => {
        const id = requireId(p);
        return text(untrustedToolText("reply", await (await deps.client()).fade(id, deps.persona(), { timeoutMs, signal })), { id });
      }),
    },
    {
      name: "kijito_startup",
      label: "Kijito: catch up",
      description:
        "Returns this agent's Kijito catch-up: its identity note, current-state note, recent memories and goals.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
      execute: wrap("kijito_startup", async (_p, signal) => {
        return text(untrustedToolText("catch-up", await (await deps.client()).startup(deps.persona(), { timeoutMs: Math.max(timeoutMs, 20_000), signal })));
      }),
    },
    {
      name: "kijito_update",
      label: "Kijito: update current state",
      description:
        "Updates this agent's current-state note in Kijito: one memory that says what the agent is doing now and " +
        "what comes next, which the catch-up shows first at the start of each session. With an id, the note's text " +
        "is replaced in place; without one, a new note is saved. Either way that note becomes the current-state " +
        "note. Returns its id.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["content"],
        properties: {
          content: {
            type: "string",
            minLength: 1,
            maxLength: 65536,
            description: "The whole note: what is being done now and what comes next.",
          },
          id: { ...ID_SCHEMA, description: "The current-state note's id, as the catch-up shows it. Leave out to start a new note." },
        },
      },
      execute: wrap("kijito_update", async (p, signal) => {
        const content = requireString(p, "content");
        const id = p.id === undefined || p.id === null || p.id === "" ? undefined : requireId(p);
        // The designation sends the id as a JSON number; refuse one it cannot carry exactly, before any write.
        if (id && !Number.isSafeInteger(Number(id))) throw new ParamError("'id' is too large to be a memory id.");
        const client = await deps.client();
        const persona = deps.persona();
        const opts = { timeoutMs, signal };
        const reply = id ? await client.update(id, { content, persona }, opts) : await client.remember({ content, persona }, opts);
        const noteId = id ?? firstMemoryId(reply);
        const saved = untrustedToolText("reply", reply);
        if (!noteId) {
          deps.log("kijito: kijito_update saved a note but the reply named no id");
          return {
            content: [{ type: "text", text: `${saved}\nkijito_update saved the note, but Kijito's reply named no memory id, so it was not made the current-state note.` }],
            details: { ok: false, updated: true, designated: false },
          };
        }
        try {
          // The note was just written; the audience must still allow a write before the second one.
          recheck("write", deps.caller, deps.policy);
          await client.setPointer(noteId, persona, opts);
        } catch (err) {
          const why = err instanceof PolicyDenied || err instanceof KijitoError ? err.message : `Unexpected error: ${redact(err)}`;
          deps.log(`kijito: kijito_update saved [${noteId}] but did not set it as the current-state note: ${redact(why)}`);
          return {
            content: [{ type: "text", text: `${saved}\nkijito_update saved note [${noteId}], but it was not made the current-state note. ${redact(why)}` }],
            details: { ok: false, id: noteId, updated: true, designated: false, ...(err instanceof KijitoError ? { kind: err.kind, status: err.status } : {}) },
          };
        }
        return text(`${saved}\nCurrent-state note: [${noteId}]. The catch-up shows it first in each new session.`, {
          id: noteId,
          created: !id,
          designated: true,
        });
      }),
    },
  ];
}

class ParamError extends KijitoError {
  constructor(message: string) {
    super("invalid_input", message);
    this.name = "ParamError";
  }
}

function requireString(p: Record<string, unknown>, key: string): string {
  const v = p[key];
  if (typeof v !== "string" || !v.trim()) throw new ParamError(`'${key}' must be a non-empty string.`);
  return v.trim();
}

function requireId(p: Record<string, unknown>): string {
  const v = p.id;
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim().replace(/^\[|\]$/g, "") : "";
  if (!/^\d{1,19}$/.test(s)) throw new ParamError("'id' must be a memory id made of digits, e.g. \"1234\".");
  return s;
}

function optionalNumber(p: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
    throw new ParamError(`'${key}' must be a number from ${min} to ${max}.`);
  }
  return v;
}
