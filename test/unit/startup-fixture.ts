// A kijito_startup reply in the order and size Kijito sends it (engine server/tools/startup.py):
// the unclaimed-agent-account notice, the 2,717-character usage guide, the identity section, then the
// current-state section (or, without one, a line in "Your Session" saying none is designated), then
// recall. Texts are copied from the engine so the catch-up is tested against what it really receives.

import * as fs from "node:fs";

const TEXTS = JSON.parse(fs.readFileSync(new URL("../fixtures/kijito-startup.json", import.meta.url), "utf8")) as {
  accountNotice: string;
  essentialGuide: string;
  fencePreamble: string;
  pointerDesignated: string;
  noPointerNudge: string;
  pointerMissing: string;
  pointerMismatch: string;
  retiredBelievedFalse: string;
  retiredFaded: string;
};

export const ACCOUNT_NOTICE = TEXTS.accountNotice;
/** The engine's _ESSENTIAL_GUIDE, verbatim (2,717 characters). */
export const ESSENTIAL_GUIDE = TEXTS.essentialGuide;
const PREAMBLE = TEXTS.fencePreamble;
const DESIGNATED = TEXTS.pointerDesignated;

let nonce = 0;
/** The engine's fence() around author-written text. */
export function fence(body: string, opts: { id?: string | number; source: string; trust?: string; inline?: boolean }): string {
  const n = `n${(++nonce).toString(16).padStart(8, "0")}`;
  const id = opts.id !== undefined ? ` id=${opts.id}` : "";
  const open = `⟦UNTRUSTED${id} src=${opts.source} trust=${opts.trust ?? "memory-content"} n=${n}⟧`;
  const close = `⟦/UNTRUSTED n=${n}⟧`;
  return opts.inline ? `${open} ${body.split(/\s+/).join(" ")} ${close}` : `${open}\n${body}\n${close}`;
}

export interface StartupOptions {
  persona?: string;
  /** The designated current-state note, if any; `render` is the engine's state for it (default: live). */
  pointer?: { id: string | number; content: string; render?: "missing" | "not_yours" | "retired" | "faded" };
  /** Leave out the account notice (a claimed account). */
  claimed?: boolean;
  /** Fenced recall bodies to include after the session section. */
  recall?: { id: string | number; content: string }[];
  /** The reply of a caller without memory.read: no pointer section and no nudge. */
  withheld?: boolean;
}

export function startupReply(opts: StartupOptions = {}): string {
  const persona = opts.persona ?? "bot";
  const sections: string[] = [];
  if (!opts.claimed) sections.push(ACCOUNT_NOTICE);
  sections.push(ESSENTIAL_GUIDE);
  sections.push(["## Your Identity\n", `Persona: ${fence(persona, { source: "persona-label", trust: "persona-label", inline: true })}`, "Project: (global)"].join("\n"));
  if (opts.withheld) {
    sections.push(`## Your Session\nPersona: ${persona}\nProject: (global)\nForgetting: halflife=30d, permanent threshold=0.85\nCapabilities: you HAVE [remember, update]`);
    sections.push(
      "## Memory content withheld\nThis session does not hold the 'recall' capability (the memory.read scope), so this " +
        "briefing leaves out everything read from your memories and mailboxes.",
    );
    return sections.join("\n\n");
  }
  if (opts.pointer) {
    const { id, content, render } = opts.pointer;
    const head = `## Your current state (pointer [${id}])\n`;
    const nudgeBase = TEXTS.noPointerNudge.replaceAll("{persona}", persona).split(" None of your live memories")[0]!;
    if (render === "missing") {
      sections.push(head + TEXTS.pointerMissing.replaceAll("{id}", String(id)).replaceAll("{persona}", persona));
    } else if (render === "not_yours") {
      sections.push(head + TEXTS.pointerMismatch.replaceAll("{id}", String(id)) + "\n" + nudgeBase);
    } else {
      sections.push(
        [
          head,
          `${PREAMBLE}\n`,
          `${DESIGNATED}\n`,
          `[${id}] imp=0.50 (2026-12-15T10:00:00+00:00)`,
          ...(render === "retired" ? [TEXTS.retiredBelievedFalse] : render === "faded" ? [TEXTS.retiredFaded] : []),
          fence(content, { id, source: `persona:${persona}` }),
        ].join("\n"),
      );
    }
  }
  const nudge = opts.pointer ? "" : `\n${TEXTS.noPointerNudge.replaceAll("{persona}", persona)}`;
  sections.push(
    `## Your Session\nPersona: ${persona}\nProject: (global)\nWelcome back, ${persona}.\n` +
      `Forgetting: halflife=30d, permanent threshold=0.85\nCapabilities: full (recall, remember, update, correct, fade, dream, hive)${nudge}`,
  );
  if (opts.recall?.length) {
    sections.push(
      "## Recall\n\n" +
        opts.recall.map((r) => `[${r.id}] 0.812 ${persona}: ${fence(r.content, { id: r.id, source: `persona:${persona}` })}`).join("\n"),
    );
  }
  return sections.join("\n\n");
}
