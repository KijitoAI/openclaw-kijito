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
// shared across sessions or personas.

import { readCurrentState, type CurrentState } from "./format.js";

export type StartupOutcome = { ok: true; text: string } | { ok: false; error: unknown };

interface SessionEntry {
  /** The session's startup: running, or done with a reply. Cleared when it fails, so it may run again. */
  startup?: Promise<StartupOutcome>;
  /** The current-state note as this session knows it: from its startup reply, then from kijito_update. */
  current?: CurrentState;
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
    this.entry(key).current = { state: "set", id, section: "", rest: "" };
  }

  /** Runs `task` after every earlier task of this session has finished. */
  exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const e = this.entry(key);
    const run = e.queue.then(task, task);
    e.queue = run.catch(() => undefined);
    return run;
  }
}
