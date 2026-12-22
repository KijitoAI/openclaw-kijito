// Agent tools. Descriptions describe what each tool does; they do not tell the
// model how to behave (a directory review rule for tool text).

import { KijitoClient, KijitoError, firstMemoryId } from "./client.js";
import { formatRecallForTool, isValidId, readCurrentState, untrustedToolText } from "./format.js";
import { PolicyDenied, decide, recheck, type Access, type DenyReason, type PolicyConfig, type TrustedCallerContext } from "./policy.js";
import { SETUP_RECORD_TAG } from "./config.js";
import { redact } from "./redact.js";
import { SessionStartups } from "./session-startup.js";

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
  /** Each session's one kijito_startup, shared with the hooks' catch-up. */
  sessions?: SessionStartups;
  /** The host's id for this call's session (session id, else key), as the catch-up keys it. */
  session?: string;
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

/** A note kijito_update already wrote, so a later refusal must not say "was not run". */
interface WrittenNote {
  id?: string;
  designated: boolean;
}

/** The audience changed after kijito_update had written its note. */
class DeniedAfterWrite extends PolicyDenied {
  readonly note: WrittenNote;
  constructor(reason: DenyReason, message: string, note: WrittenNote) {
    super(reason, message);
    this.name = "DeniedAfterWrite";
    this.note = note;
  }
}

export function createTools(deps: ToolDeps): KijitoTool[] {
  const timeoutMs = deps.timeoutMs ?? 15_000;
  // A call with no session id or key gets a store of its own, living only as long as these tools (the one
  // run the host built them for), so what it learned cannot outlive a session or reach another one.
  const sessions = deps.session === undefined ? new SessionStartups() : (deps.sessions ?? new SessionStartups());
  /** Results of calls that already changed memory, and what they changed. */
  const written = new WeakMap<ToolResult, WrittenNote>();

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
        try {
          recheck(access, deps.caller, deps.policy);
        } catch (err) {
          const note = written.get(result);
          if (err instanceof PolicyDenied && note) return deniedAfterWrite(name, err.reason, note);
          throw err;
        }
        return result;
      } catch (err) {
        if (err instanceof DeniedAfterWrite) return deniedAfterWrite(name, err.reason, err.note);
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

  /** The conversation lost write access after the note was written: say what was saved (its id only). */
  const deniedAfterWrite = (name: ToolName, reason: string, note: WrittenNote): ToolResult => {
    deps.log(`kijito: ${name} wrote its note, then this conversation lost write access (${reason})`);
    const what = !note.id
      ? `${name} saved a note`
      : note.designated
        ? `${name} saved current-state note [${note.id}]`
        : `${name} saved the note as [${note.id}] but did not make it the current-state note`;
    return {
      content: [{ type: "text", text: `${what}; this conversation can no longer change memory.` }],
      details: { ok: false, denied: true, reason, updated: true, designated: note.designated, ...(note.id ? { id: note.id } : {}) },
    };
  };

  /** kijito_update refused before any write; one sentence the agent can act on. */
  const refusedUpdate = (reason: string, sentence: string, extra: Record<string, unknown> = {}): ToolResult => {
    deps.log(`kijito: kijito_update refused (${reason})`);
    return {
      content: [{ type: "text", text: `kijito_update was not run: ${sentence}` }],
      details: { ok: false, refused: true, reason, ...extra },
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
        "Importance runs from 0 to 1: about 0.5 is useful context, and 0.85 and above is for rules that must never be " +
        "forgotten. Nothing leaves recall on its own: a memory goes only when it is faded or corrected.",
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
        const persona = deps.persona();
        const result = await (await deps.client()).correct(id, { content, persona }, { timeoutMs, signal });
        const newId = firstMemoryId(result.replace(`[${id}]`, ""));
        // Correcting the current-state note moves Kijito's designation to the correction; this session follows.
        sessions.corrected(SessionStartups.key(persona, deps.session), id, newId);
        return text(untrustedToolText("reply", result), { corrected: id, id: newId });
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
        "Updates this agent's current-state note in Kijito: the one memory that says what the agent is doing now and " +
        "what comes next, which the catch-up shows first at the start of each session. It edits only that note: its " +
        "text is replaced in place, or, while the agent has no current-state note, a new one is saved and becomes it. " +
        "Any other memory's id is refused; kijito_correct changes other memories. Returns the note's id.",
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
          id: { ...ID_SCHEMA, description: "Optional: the current-state note's id, as the catch-up shows it. Any other id is refused." },
        },
      },
      execute: wrap("kijito_update", async (p, signal) => {
        const content = requireString(p, "content");
        const asked = p.id === undefined || p.id === null || p.id === "" ? undefined : requireId(p);
        if (asked && !Number.isSafeInteger(Number(asked))) throw new ParamError("'id' is too large to be a memory id.");
        const persona = deps.persona();
        // One update at a time per session, so two calls cannot each save a first note.
        return sessions.exclusive(SessionStartups.key(persona, deps.session), () => updateNote(content, asked, persona, signal));
      }),
    },
  ];

  /**
   * kijito_update's work. Which memory is the current-state note comes from Kijito, never from the
   * model's argument: from this session's one kijito_startup (its catch-up), or, when the session has
   * not run one yet, from running it now as that one startup. Never a second startup in the session.
   */
  async function updateNote(content: string, asked: string | undefined, persona: string, signal?: AbortSignal): Promise<ToolResult> {
    const client = await deps.client();
    const opts = { timeoutMs, signal };
    const key = SessionStartups.key(persona, deps.session);

    let current = sessions.current(key);
    if (!current) {
      // Not bound to this call's signal: the startup belongs to the session, not to one tool call.
      const out = await sessions.ensure(key, () => client.startup(persona, { timeoutMs: Math.max(timeoutMs, 20_000) }));
      if (!out.ok) {
        const err = out.error;
        if (!(err instanceof KijitoError)) throw err;
        return refusedUpdate(
          "pointer_unreadable",
          `your current-state note could not be looked up in Kijito (${redact(err.message)}), so nothing was changed.`,
          { kind: err.kind, ...(err.status ? { status: err.status } : {}) },
        );
      }
      current = sessions.current(key) ?? { state: "unknown" };
    }
    if (current.state === "unknown") {
      return refusedUpdate(
        "pointer_unreadable",
        "this session's Kijito catch-up did not say which memory is your current-state note, so nothing was changed.",
      );
    }
    if (current.state === "set" && current.notEditable) {
      // Never edit a retired record, another persona's memory, or a memory that is gone.
      const why = {
        missing: "no longer in your Kijito account",
        not_yours: "another persona's memory",
        retired: "retired as believed-false (kept for the record)",
      }[current.notEditable];
      return refusedUpdate(
        "note_not_editable",
        `your current-state note [${current.id}] is ${why}, so it cannot be edited and nothing was changed.`,
        { currentStateNote: current.id },
      );
    }
    if (asked !== undefined && (current.state !== "set" || !sameId(asked, current.id))) {
      return current.state === "set"
        ? refusedUpdate(
            "not_current_state_note",
            `this tool edits only your current-state note [${current.id}]; to fix another memory use kijito_correct.`,
            { currentStateNote: current.id },
          )
        : refusedUpdate(
            "not_current_state_note",
            "this tool edits only your current-state note, and none is set yet (leave out the id to start one); " +
              "to fix another memory use kijito_correct.",
          );
    }
    // The read was awaited: the audience must still allow a write before the first one.
    recheck("write", deps.caller, deps.policy);

    if (current.state === "set") {
      // Edit in place. The designation already names this note, and a PATCH keeps it.
      const reply = await client.update(current.id, { content, persona }, opts);
      const result = text(
        `${untrustedToolText("reply", reply)}\nCurrent-state note: [${current.id}]. Its text was replaced in place; ` +
          "the catch-up shows it first in each new session.",
        { id: current.id, created: false, designated: true },
      );
      written.set(result, { id: current.id, designated: true });
      return result;
    }

    // No current-state note yet. A note this tool saved earlier in the session but could not designate is
    // reused (its text replaced), so a failed designation never leaves a second note; otherwise save one,
    // tagged as Kijito's setup text tags it, and designate it.
    const pending = sessions.undesignated(key);
    let noteId: string | undefined;
    let saved: string;
    if (pending) {
      try {
        saved = untrustedToolText("reply", await client.update(pending, { content, persona }, opts));
      } catch (err) {
        // That note is gone: the next call saves a new one.
        if (err instanceof KijitoError && (err.status === 404 || err.status === 410)) sessions.setUndesignated(key, undefined);
        throw err;
      }
      noteId = pending;
    } else {
      const reply = await client.remember({ content, persona, tags: [SETUP_RECORD_TAG] }, opts);
      saved = untrustedToolText("reply", reply);
      noteId = /^\s*Deduplicated\b/.test(reply) ? undefined : firstMemoryId(reply);
      if (!noteId) {
        // Never designate a memory this call did not create.
        deps.log("kijito: kijito_update saved a note but the reply named no new memory id");
        const result: ToolResult = {
          content: [{ type: "text", text: `${saved}\nkijito_update's reply named no new memory id, so no note was made the current-state note.` }],
          details: { ok: false, updated: true, designated: false },
        };
        written.set(result, { designated: false });
        return result;
      }
      sessions.setUndesignated(key, noteId); // until the designation below succeeds
    }
    try {
      // The note was just written; the audience must still allow a write before the second one.
      recheck("write", deps.caller, deps.policy);
    } catch (err) {
      if (err instanceof PolicyDenied) throw new DeniedAfterWrite(err.reason, err.message, { id: noteId, designated: false });
      throw err;
    }
    try {
      await client.setPointer(noteId, persona, opts);
    } catch (err) {
      const why = err instanceof KijitoError ? err.message : `Unexpected error: ${redact(err)}`;
      deps.log(`kijito: kijito_update saved [${noteId}] but did not set it as the current-state note: ${redact(why)}`);
      const result: ToolResult = {
        content: [{ type: "text", text: `${saved}\nkijito_update saved note [${noteId}], but it was not made the current-state note. ${redact(why)}` }],
        details: { ok: false, id: noteId, updated: true, designated: false, ...(err instanceof KijitoError ? { kind: err.kind, status: err.status } : {}) },
      };
      written.set(result, { id: noteId, designated: false });
      return result;
    }
    // This session now knows its note: later updates edit it without another startup.
    sessions.designated(key, noteId);
    const result = text(`${saved}\nCurrent-state note: [${noteId}] (a new note). The catch-up shows it first in each new session.`, {
      id: noteId,
      created: !pending,
      designated: true,
    });
    written.set(result, { id: noteId, designated: true });
    return result;
  }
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

/** Two memory ids name the same memory (digits compared as numbers, so "0124" is 124). */
function sameId(a: string, b: string): boolean {
  return BigInt(a) === BigInt(b);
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
