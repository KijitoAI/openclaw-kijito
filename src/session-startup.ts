// One kijito_startup per session.
//
// Kijito's startup assumes it runs once per session: it records the account's `second_session_at`
// whenever it finds a memory of the person's own created before it began (engine
// server/tools/startup.py, _note_second_session), so a second startup in the same session reads as a
// second session. The plugin's startup is therefore the session's catch-up, and nothing else calls it:
// kijito_update reads which memory is the current-state note from what that one startup returned, and
// from its own designation after it creates a note. If kijito_update runs before the session's
// catch-up has run (or after it failed), it runs that one startup itself, and the catch-up does not
// run again later in the session.
//
// A session is (persona, session id or key) as the host stamps it on hooks and tools; nothing here is
// shared across sessions or personas. Tool calls that carry neither get a store of their own that lives
// only as long as the tools the host built for that one run (src/tools.ts), so it cannot outlive a session.
//
// What this does not cover (no engine change in these PRs): the model-callable kijito_startup tool calls
// the engine itself; a catch-up that failed or timed out on this side may already have run on the server,
// and kijito_update then runs it again; and this store lives as long as the plugin process, so a gateway
// restart or plugin reload in the middle of a session starts over.

import { readCurrentState, type CurrentState } from "./format.js";

export type StartupOutcome = { ok: true; text: string } | { ok: false; error: unknown };

interface SessionEntry {
  /** The session's startup: running, or done with a reply. Cleared when it fails, so it may run again. */
  startup?: Promise<StartupOutcome>;
  /** The current-state note as this session knows it: from its startup reply, then from kijito_update. */
  current?: CurrentState;
  /** A note kijito_update saved in this session whose designation failed: retried before saving another. */
  undesignated?: string;
  /** kijito_update calls of this session, one at a time (two at once could each save a first note). */
  queue: Promise<unknown>;
}

const MAX_SESSIONS = 500;

export class SessionStartups {
  private readonly entries = new Map<string, SessionEntry>();

  /** The key of one session: the persona and the host's session id (else key); undefined without either. */
  static key(persona: string, session: string | undefined): string {
    return `${persona}\u0000${session ?? ""}`;
  }

  private entry(key: string): SessionEntry {
    let e = this.entries.get(key);
    if (!e) {
      e = { queue: Promise.resolve() };
      this.entries.set(key, e);
      if (this.entries.size > MAX_SESSIONS) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
    }
    return e;
  }

  /** Whether this session's startup is running or has replied. */
  started(key: string): boolean {
    return this.entries.get(key)?.startup !== undefined;
  }

  /**
   * The session's one startup: `fetch` runs only if no startup is running or has replied in this
   * session. A reply fills the session's current-state note; a failure lets a later call try again.
   */
  ensure(key: string, fetch: () => Promise<string>): Promise<StartupOutcome> {
    const e = this.entry(key);
    if (e.startup) return e.startup;
    const run: Promise<StartupOutcome> = fetch().then(
      (text) => {
        e.current = readCurrentState(text);
        return { ok: true as const, text };
      },
      (error: unknown) => {
        if (e.startup === run) e.startup = undefined;
        return { ok: false as const, error };
      },
    );
    e.startup = run;
    return run;
  }

  /** The current-state note this session knows about, or undefined before its startup replied. */
  current(key: string): CurrentState | undefined {
    return this.entries.get(key)?.current;
  }

  /** kijito_update created and designated note `id` in this session. */
  designated(key: string, id: string): void {
    const e = this.entry(key);
    e.current = { state: "set", id, section: "", rest: "" };
    e.undesignated = undefined;
  }

  /** A note kijito_update saved in this session but could not designate (undefined clears it). */
  undesignated(key: string): string | undefined {
    return this.entries.get(key)?.undesignated;
  }

  setUndesignated(key: string, id: string | undefined): void {
    this.entry(key).undesignated = id;
  }

  /**
   * kijito_correct retired memory `oldId` and saved its correction `newId`. When `oldId` is this
   * session's current-state note, Kijito moves the designation to the correction (engine
   * pointers.follow_correction), and so does this session. A correction whose id is unknown leaves the
   * session not knowing its note: kijito_update then refuses rather than edit the retired one.
   */
  corrected(key: string, oldId: string, newId: string | undefined): void {
    const e = this.entries.get(key);
    const current = e?.current;
    if (!e || current?.state !== "set" || BigInt(current.id) !== BigInt(oldId)) return;
    e.current = newId ? { state: "set", id: newId, section: "", rest: "" } : { state: "unknown" };
  }

  /** Runs `task` after every earlier task of this session has finished. */
  exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const e = this.entry(key);
    const run = e.queue.then(task, task);
    e.queue = run.catch(() => undefined);
    return run;
  }
}
