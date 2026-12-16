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
function fakeKijito(opts: { failStartups?: number; slowStartupMs?: number } = {}) {
  const notes = new Map<number, string>();
  const pointers = new Map<string, number>();
  let nextId = 900;
  let failures = opts.failStartups ?? 0;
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
      const text = startupReply({ persona, pointer: id !== undefined ? { id, content: notes.get(id)! } : undefined });
      return json(200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
    },
    "POST /api/recall": () => json(200, { result: [] }),
    "POST /api/remember": (req) => {
      const id = nextId++;
      notes.set(id, req.body.content);
      return json(200, { result: `Remembered [${id}] (scope=global, persona=${req.body.persona})` });
    },
    "POST /api/persona/pointer": (req) => {
      pointers.set(req.body.persona, req.body.memory_id);
      return json(200, { result: `Designated memory [${req.body.memory_id}] as the current-state pointer.` });
    },
  };
  for (let id = 100; id < 1000; id++) {
    routes[`PATCH /api/memory/${id}`] = (req) => {
      notes.set(id, req.body.content);
      return json(200, { result: `Updated [${id}]` });
    };
  }
  const f = fakeFetch(routes);
  const client = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, fetchImpl: f.impl });
  return { f, client, notes, pointers, startups };
}

function plugin(k: ReturnType<typeof fakeKijito>, persona = () => "bot") {
  const cfg = parseConfig({ apiKey: TEST_KEY }, {});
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
