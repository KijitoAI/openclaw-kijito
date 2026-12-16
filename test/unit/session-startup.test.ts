// River's ruling on the fold (2026-12-16): each plugin calls kijito_startup at most once per session,
// and that call is the session's own catch-up. kijito_update reads the current-state note from it, or
// from its own designation; if it runs before the catch-up, it runs that one startup itself.
// (Kijito's startup records second_session_at whenever it sees an earlier memory of the person's own,
// so a second startup in one session reads as a second session.)

import { describe, expect, it } from "vitest";
import { KijitoClient } from "../../src/client.js";
import { parseConfig } from "../../src/config.js";
import { createHooks } from "../../src/hooks.js";
import { SessionStartups } from "../../src/session-startup.js";
import { createTools, type KijitoTool } from "../../src/tools.js";
import { TEST_KEY, fakeFetch, json, type Route } from "./helpers.js";
import { startupReply } from "./startup-fixture.js";

const OWNER = { agentId: "main", memoryAudience: { kind: "owner-private", agentId: "main" }, senderIsOwner: true } as const;

/** A small stateful Kijito: notes get ids, set_pointer designates one, startup shows it like Kijito does. */
function fakeKijito(
  opts: { failStartups?: number; slowStartupMs?: number; failPointers?: number; correctReplyWithoutId?: boolean } = {},
) {
  const notes = new Map<number, string>();
  const pointers = new Map<string, number>();
  /** How startup renders a persona's pointer (default: a live note of its own). */
  const renders = new Map<string, "missing" | "not_yours" | "retired" | "faded">();
  const retired = new Set<number>();
  let nextId = 900;
  let failures = opts.failStartups ?? 0;
  let pointerFailures = opts.failPointers ?? 0;
  const startups: string[] = [];
  const routes: Record<string, Route> = {
    "POST /mcp": async (req) => {
      const persona = req.body.params.arguments.persona as string;
      startups.push(persona);
      if (opts.slowStartupMs) await new Promise((r) => setTimeout(r, opts.slowStartupMs));
      if (failures > 0) {
        failures--;
        return json(503, { error: "restarting" });
      }
      const id = pointers.get(persona);
      const text = startupReply({
        persona,
        pointer: id !== undefined ? { id, content: notes.get(id) ?? "", render: renders.get(persona) } : undefined,
      });
      return json(200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
    },
    "POST /api/recall": () => json(200, { result: [] }),
    "POST /api/remember": (req) => {
      const id = nextId++;
      notes.set(id, req.body.content);
      return json(200, { result: `Remembered [${id}] (scope=global, persona=${req.body.persona})` });
    },
    "POST /api/persona/pointer": (req) => {
      if (pointerFailures > 0) {
        pointerFailures--;
        return json(503, { error: "restarting" });
      }
      pointers.set(req.body.persona, req.body.memory_id);
      return json(200, { result: `Designated memory [${req.body.memory_id}] as the current-state pointer.` });
    },
  };
  for (let id = 100; id < 1000; id++) {
    routes[`PATCH /api/memory/${id}`] = (req) => {
      notes.set(id, req.body.content); // like the engine: a content-only PATCH of a retired memory is accepted
      return json(200, { result: `Updated [${id}]` });
    };
    routes[`POST /api/memory/${id}/correct`] = (req) => {
      const cid = nextId++;
      notes.set(cid, req.body.content);
      retired.add(id);
      // engine store.add_correction -> pointers.follow_correction: the designation moves to the correction
      for (const [who, v] of pointers) if (v === id) pointers.set(who, cid);
      return json(200, { result: opts.correctReplyWithoutId ? "Corrected." : `Correction [${cid}] replaces [${id}]` });
    };
  }
  const f = fakeFetch(routes);
  const client = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, fetchImpl: f.impl });
  return { f, client, notes, pointers, startups, renders, retired };
}

function plugin(k: ReturnType<typeof fakeKijito>, persona = () => "bot", raw: Record<string, unknown> = {}) {
  const cfg = parseConfig({ apiKey: TEST_KEY, ...raw }, {});
  const sessions = new SessionStartups();
  const hooks = createHooks({ cfg, client: async () => k.client, persona, log: () => {}, sessions });
  const tools = (session: string | undefined, who = persona) =>
    Object.fromEntries(
      createTools({ client: async () => k.client, persona: who, log: () => {}, caller: OWNER, policy: cfg, sessions, session }).map((t) => [t.name, t]),
    ) as Record<string, KijitoTool>;
  const turn = (sessionId: string, prompt = "where were we?") =>
    hooks.beforePromptBuild({ prompt }, { ...OWNER, sessionKey: "agent:main:main", sessionId });
  return { hooks, tools, turn };
}

const writes = (k: ReturnType<typeof fakeKijito>) =>
  k.f.requests.filter((r) => r.method === "PATCH" || r.path === "/api/remember" || r.path === "/api/persona/pointer").map((r) => `${r.method} ${r.path}`);

describe("one kijito_startup per session (river's ruling)", () => {
  it("a catch-up, then three kijito_update calls (one saves the note, two edit it): exactly one startup", async () => {
    const k = fakeKijito();
    const p = plugin(k);
    const first = await p.turn("s1");
    expect(first?.prependContext).toContain("<kijito-catch-up>");
    const t = p.tools("s1");
    const a = await t.kijito_update!.execute("u1", { content: "Now: one." });
    const b = await t.kijito_update!.execute("u2", { content: "Now: two." });
    const c = await t.kijito_update!.execute("u3", { id: String(a.details.id), content: "Now: three." });
    expect(k.startups).toEqual(["bot"]);
    expect([a.details, b.details, c.details].map((d) => [d.ok, d.created])).toEqual([[true, true], [true, false], [true, false]]);
    expect(writes(k)).toEqual(["POST /api/remember", "POST /api/persona/pointer", "PATCH /api/memory/900", "PATCH /api/memory/900"]);
    expect(k.notes.get(900)).toBe("Now: three.");
    // Later turns of the session do not run it again either.
    await p.turn("s1", "and now?");
    expect(k.startups).toHaveLength(1);
  });

  it("kijito_update before any catch-up runs the session's one startup; the catch-up is not run (or shown) later", async () => {
    const k = fakeKijito();
    const p = plugin(k);
    const t = p.tools("s1");
    expect((await t.kijito_update!.execute("u1", { content: "Now: one." })).details).toMatchObject({ ok: true, created: true });
    expect(k.startups).toHaveLength(1);
    const later = await p.turn("s1");
    expect(later?.prependContext ?? "").not.toContain("<kijito-catch-up>");
    expect((await t.kijito_update!.execute("u2", { content: "Now: two." })).details).toMatchObject({ ok: true, created: false, id: "900" });
    expect(k.startups).toHaveLength(1);
  });

  it("a second session makes its own one call, and finds the note the first session designated", async () => {
    const k = fakeKijito();
    const p = plugin(k);
    await p.turn("s1");
    await p.tools("s1").kijito_update!.execute("u1", { content: "Now: one." });
    expect(k.startups).toHaveLength(1);
    const second = await p.turn("s2");
    expect(k.startups).toHaveLength(2);
    expect(second!.prependContext!.split("\n")[2]).toBe("Current-state note: [900]");
    const r = await p.tools("s2").kijito_update!.execute("u2", { content: "Now: from session two." });
    expect(r.details).toMatchObject({ ok: true, id: "900", created: false });
    expect(k.startups).toHaveLength(2);
  });

  it("a kijito_update that arrives while the catch-up is still running waits for that same call", async () => {
    const k = fakeKijito({ slowStartupMs: 300 });
    const cfg = parseConfig({ apiKey: TEST_KEY, recallTimeoutMs: 250 }, {});
    const sessions = new SessionStartups();
    const hooks = createHooks({ cfg, client: async () => k.client, persona: () => "bot", log: () => {}, sessions });
    // The turn gives up waiting after 250 ms; the startup itself goes on and fills the session.
    await hooks.beforePromptBuild({ prompt: "hello there" }, { ...OWNER, sessionKey: "k", sessionId: "s1" });
    const t = createTools({ client: async () => k.client, persona: () => "bot", log: () => {}, caller: OWNER, policy: cfg, sessions, session: "s1" });
    const r = await t.find((x) => x.name === "kijito_update")!.execute("u", { content: "Now: x." });
    expect(r.details).toMatchObject({ ok: true, created: true });
    expect(k.startups).toHaveLength(1);
  });

  it("after a failed catch-up, kijito_update runs the startup again (the failed one returned nothing)", async () => {
    const k = fakeKijito({ failStartups: 1 });
    const p = plugin(k);
    const first = await p.turn("s1");
    expect(first?.prependContext ?? "").not.toContain("<kijito-catch-up>");
    const r = await p.tools("s1").kijito_update!.execute("u", { content: "Now: x." });
    expect(r.details).toMatchObject({ ok: true, created: true });
    expect(k.startups).toHaveLength(2);
    await p.tools("s1").kijito_update!.execute("u2", { content: "Now: y." });
    expect(k.startups).toHaveLength(2);
  });

  it("a failed look-up writes nothing", async () => {
    const k = fakeKijito({ failStartups: 5 });
    const p = plugin(k);
    const r = await p.tools("s1").kijito_update!.execute("u", { content: "Now: x." });
    expect(r.details).toMatchObject({ ok: false, refused: true, reason: "pointer_unreadable", status: 503 });
    expect(writes(k)).toEqual([]);
  });

  it("is per persona: two personas in one session each make their own call", async () => {
    const k = fakeKijito();
    const p = plugin(k);
    await p.tools("s1", () => "alpha").kijito_update!.execute("u1", { content: "Now: alpha." });
    await p.tools("s1", () => "beta").kijito_update!.execute("u2", { content: "Now: beta." });
    await p.tools("s1", () => "alpha").kijito_update!.execute("u3", { content: "Now: alpha again." });
    expect(k.startups).toEqual(["alpha", "beta"]);
    expect(k.pointers.get("alpha")).toBe(900);
    expect(k.pointers.get("beta")).toBe(901);
  });

  it("two kijito_update calls at once in a session with no note save one note, not two", async () => {
    const k = fakeKijito();
    const p = plugin(k);
    const t = p.tools("s1");
    const [a, b] = await Promise.all([
      t.kijito_update!.execute("u1", { content: "Now: one." }),
      t.kijito_update!.execute("u2", { content: "Now: two." }),
    ]);
    expect([a.details.created, b.details.created]).toEqual([true, false]);
    expect(writes(k).filter((w) => w === "POST /api/remember")).toHaveLength(1);
    expect(k.startups).toHaveLength(1);
  });
});

describe("fold 3: the session's note stays true, and the catch-up reaches the model", () => {
  it("HIGH-A: after the plugin's own kijito_correct of the note, kijito_update edits the correction, never the retired note", async () => {
    const k = fakeKijito();
    const p = plugin(k);
    await p.turn("s1");
    const t = p.tools("s1");
    const a = await t.kijito_update!.execute("u1", { content: "Now: one." });
    const noteId = Number(a.details.id);
    const c = await t.kijito_correct!.execute("c1", { id: String(noteId), content: "Now: corrected." });
    const correctionId = Number(c.details.id);
    expect(k.pointers.get("bot")).toBe(correctionId);
    const u = await t.kijito_update!.execute("u2", { content: "Now: two." });
    expect(u.details).toMatchObject({ ok: true, id: String(correctionId), created: false });
    expect(k.notes.get(noteId)).toBe("Now: one."); // the retired record is untouched
    expect(k.notes.get(correctionId)).toBe("Now: two.");
    // the old id is refused now; the correction's id is accepted
    const old = await t.kijito_update!.execute("u3", { id: String(noteId), content: "x" });
    expect(old.details).toMatchObject({ ok: false, reason: "not_current_state_note", currentStateNote: String(correctionId) });
    expect(k.startups).toHaveLength(1);
  });

  it("HIGH-A: a correction of another memory leaves the note alone; one whose reply names no id makes kijito_update refuse", async () => {
    const k = fakeKijito();
    const p = plugin(k);
    await p.turn("s1");
    const t = p.tools("s1");
    const a = await t.kijito_update!.execute("u1", { content: "Now: one." });
    await t.kijito_correct!.execute("c1", { id: "101", content: "an unrelated fix" });
    expect((await t.kijito_update!.execute("u2", { content: "Now: two." })).details).toMatchObject({ ok: true, id: a.details.id });

    const k2 = fakeKijito({ correctReplyWithoutId: true });
    const p2 = plugin(k2);
    await p2.turn("s1");
    const t2 = p2.tools("s1");
    const b = await t2.kijito_update!.execute("u1", { content: "Now: one." });
    await t2.kijito_correct!.execute("c1", { id: String(b.details.id), content: "Now: corrected." });
    const before = writes(k2).length;
    const r = await t2.kijito_update!.execute("u2", { content: "Now: two." });
    expect(r.details).toMatchObject({ ok: false, refused: true, reason: "pointer_unreadable" });
    expect(writes(k2)).toHaveLength(before);
  });

  for (const [render, why] of [
    ["missing", "no longer in your Kijito account"],
    ["not_yours", "another persona's memory"],
    ["retired", "retired as believed-false"],
  ] as const) {
    it(`NIT-A: a pointer the engine shows as ${render} is not edited: kijito_update refuses and writes nothing`, async () => {
      const k = fakeKijito();
      k.pointers.set("bot", 777);
      k.notes.set(777, "a known-wrong claim kept for audit");
      k.renders.set("bot", render);
      const p = plugin(k);
      await p.turn("s1");
      const r = await p.tools("s1").kijito_update!.execute("u", { content: "Now: x." });
      expect(r.details).toMatchObject({ ok: false, refused: true, reason: "note_not_editable", currentStateNote: "777" });
      expect(r.content[0]!.text).toBe(
        `kijito_update was not run: your current-state note [777] is ${why}${render === "retired" ? " (kept for the record)" : ""}, so it cannot be edited and nothing was changed.`,
      );
      expect(writes(k)).toEqual([]);
      expect(k.notes.get(777)).toBe("a known-wrong claim kept for audit");
    });
  }

  it("NIT-A: a faded note (still believed) is still edited, as Kijito's own text says", async () => {
    const k = fakeKijito();
    k.pointers.set("bot", 778);
    k.notes.set(778, "Now: old.");
    k.renders.set("bot", "faded");
    const p = plugin(k);
    await p.turn("s1");
    const r = await p.tools("s1").kijito_update!.execute("u", { content: "Now: fresh." });
    expect(r.details).toMatchObject({ ok: true, id: "778" });
    expect(writes(k)).toEqual(["PATCH /api/memory/778"]);
  });

  it("MEDIUM-B: on default settings, a catch-up slower than the turn's deadline is shown on the next turn (one startup)", async () => {
    const k = fakeKijito({ slowStartupMs: 3000 });
    k.pointers.set("bot", 779);
    k.notes.set(779, "Now: the note.");
    const p = plugin(k); // default config: recallTimeoutMs 2500
    const first = await p.turn("s1");
    expect(first?.prependContext ?? "").not.toContain("<kijito-catch-up>");
    await new Promise((r) => setTimeout(r, 700));
    const second = await p.turn("s1");
    expect(second!.prependContext!.split("\n")[2]).toBe("Current-state note: [779]");
    expect(second!.prependContext).toContain("> Now: the note.");
    const third = await p.turn("s1");
    expect(third?.prependContext ?? "").not.toContain("<kijito-catch-up>");
    expect(k.startups).toHaveLength(1);
  }, 15_000);

  it("MEDIUM-A: the catch-up drops the guide's 'Start each session: call kijito_startup' line (it just ran), and nothing else", async () => {
    const k = fakeKijito();
    const p = plugin(k);
    const block = (await p.turn("s1"))!.prependContext!;
    expect(block).not.toContain("**Start each session:**");
    const { buildStartupBlock } = await import("../../src/format.js");
    const kept = buildStartupBlock(
      startupReply({ pointer: { id: 5, content: "**Start each session:** call `kijito_startup` (my own note says so)" } }),
      8000,
    )!;
    expect(kept).toContain("> **Start each session:** call `kijito_startup` (my own note says so)"); // inside the fence: kept
    expect(kept).toContain("**Find things:**");
    expect(kept.match(/\*\*Start each session:\*\*/g)).toHaveLength(1);
  });

  it("NIT-B: tool calls with no session id or key do not share what they learned across runs", async () => {
    const k = fakeKijito();
    const p = plugin(k);
    const a = await p.tools(undefined).kijito_update!.execute("u1", { content: "Now: one." });
    k.pointers.set("bot", 555); // another client designates another note between the two runs
    k.notes.set(555, "other client's note");
    const b = await p.tools(undefined).kijito_update!.execute("u2", { content: "Now: two." });
    expect(k.startups).toHaveLength(2);
    expect(b.details).toMatchObject({ ok: true, id: "555" });
    expect(k.notes.get(Number(a.details.id))).toBe("Now: one.");
  });

  it("NIT-D: when designating a new note fails, the next call designates that same note instead of saving another", async () => {
    const k = fakeKijito({ failPointers: 1 });
    const p = plugin(k);
    await p.turn("s1");
    const t = p.tools("s1");
    const a = await t.kijito_update!.execute("u1", { content: "Now: one." });
    expect(a.details).toMatchObject({ ok: false, id: "900", designated: false });
    const b = await t.kijito_update!.execute("u2", { content: "Now: two." });
    expect(b.details).toMatchObject({ ok: true, id: "900", designated: true, created: false });
    expect(writes(k)).toEqual([
      "POST /api/remember",
      "POST /api/persona/pointer",
      "PATCH /api/memory/900",
      "POST /api/persona/pointer",
    ]);
    expect(k.pointers.get("bot")).toBe(900);
    expect(k.notes.get(900)).toBe("Now: two.");
    const c = await t.kijito_update!.execute("u3", { content: "Now: three." });
    expect(c.details).toMatchObject({ ok: true, id: "900", created: false });
    expect(writes(k).filter((w) => w === "POST /api/remember")).toHaveLength(1);
  });
});
