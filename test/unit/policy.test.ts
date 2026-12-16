// ClawScan MCP07 regression tests: one authorization policy for tools, hooks and the
// memory runtime, decided from trusted host context only, default deny.

import { describe, expect, it } from "vitest";
import { KijitoClient } from "../../src/client.js";
import { parseConfig } from "../../src/config.js";
import { createHooks } from "../../src/hooks.js";
import { createProviderRuntime } from "../../src/memory-runtime.js";
import { decide, type TrustedCallerContext } from "../../src/policy.js";
import { TOOL_ACCESS, TOOL_NAMES, createTools, type ToolName } from "../../src/tools.js";
import { TEST_KEY, captureLog, fakeFetch, json } from "./helpers.js";

const ROUTES = {
  "POST /api/remember": () => json(200, { result: "Remembered [5]." }),
  "POST /api/recall": () => json(200, { result: [{ id: 5, score: 0.9, content: "private fact" }] }),
  "GET /api/memory/5": () => json(200, { result: "Memory [5] private fact" }),
  "POST /api/memory/5/correct": () => json(200, { result: "Correction [6] replaces [5]" }),
  "POST /api/memory/5/fade": () => json(200, { result: "Faded [5]." }),
  "PATCH /api/memory/5": () => json(200, { result: "Updated [5]" }),
  "POST /api/persona/pointer": () => json(200, { result: "Current-state pointer for bot is now [5]." }),
  "POST /mcp": () => json(200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "catch-up" }] } }),
};

const ARGS: Record<ToolName, Record<string, unknown>> = {
  kijito_remember: { content: "a fact" },
  kijito_recall: { query: "fact" },
  kijito_get: { id: "5" },
  kijito_correct: { id: "5", content: "fixed" },
  kijito_fade: { id: "5" },
  kijito_startup: {},
  kijito_update: { id: "5", content: "Now: testing the plugin. Next: ship it." },
};

/** Requests a successful call makes: kijito_update writes the note, then designates it. */
const REQUESTS: Partial<Record<ToolName, number>> = { kijito_update: 2 };

const OWNER: TrustedCallerContext = { agentId: "main", memoryAudience: { kind: "owner-private", agentId: "main" }, senderIsOwner: true };
const GROUP: TrustedCallerContext = { agentId: "main", memoryAudience: { kind: "conversation", agentId: "main" }, senderIsOwner: false };
const GROUP_OWNER_SENDER: TrustedCallerContext = { agentId: "main", memoryAudience: { kind: "conversation", agentId: "main" }, senderIsOwner: true };
const NON_OWNER_DM: TrustedCallerContext = { agentId: "main", memoryAudience: { kind: "conversation", agentId: "main" }, senderIsOwner: false };
const UNKNOWN: TrustedCallerContext = { agentId: "main" };
const UNKNOWN_OWNER_BIT: TrustedCallerContext = { agentId: "main", senderIsOwner: true };
const OTHER_AGENT: TrustedCallerContext = { agentId: "main", memoryAudience: { kind: "owner-private", agentId: "other" } };
const CONTRADICTORY: TrustedCallerContext = { agentId: "main", memoryAudience: { kind: "owner-private", agentId: "main" }, senderIsOwner: false };
const STALE: TrustedCallerContext = {
  ...OWNER,
  assertMemoryAudienceCurrent: () => {
    throw new Error("stale");
  },
};

function toolsFor(caller: TrustedCallerContext, raw: Record<string, unknown> = {}) {
  const f = fakeFetch(ROUTES);
  const logs = captureLog();
  const cfg = parseConfig({ apiKey: TEST_KEY, ...raw }, {});
  const client = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, fetchImpl: f.impl });
  const tools = createTools({ client: async () => client, persona: () => "bot", log: logs.log, caller, policy: cfg });
  return { f, logs, tools: Object.fromEntries(tools.map((t) => [t.name, t])) };
}

async function run(caller: TrustedCallerContext, name: ToolName, raw: Record<string, unknown> = {}) {
  const t = toolsFor(caller, raw);
  const r = await t.tools[name]!.execute("id", ARGS[name]);
  return { r, requests: t.f.requests.length, text: r.content.map((c) => c.text).join("\n") };
}

describe("every tool handler, invoked directly, enforces the policy", () => {
  const READS = TOOL_NAMES.filter((n) => TOOL_ACCESS[n] === "read");
  const WRITES = TOOL_NAMES.filter((n) => TOOL_ACCESS[n] === "write");

  it("classifies the seven tools", () => {
    expect(READS.sort()).toEqual(["kijito_get", "kijito_recall", "kijito_startup"]);
    expect(WRITES.sort()).toEqual(["kijito_correct", "kijito_fade", "kijito_remember", "kijito_update"]);
  });

  for (const name of TOOL_NAMES) {
    it(`${name}: owner in a private conversation → runs`, async () => {
      const { r, requests } = await run(OWNER, name);
      expect(r.details.ok).toBe(true);
      expect(requests).toBe(REQUESTS[name] ?? 1);
    });

    for (const [label, caller] of [
      ["group conversation", GROUP],
      ["non-owner direct message", NON_OWNER_DM],
      ["missing audience metadata", UNKNOWN],
      ["audience for another agent", OTHER_AGENT],
      ["stale audience", STALE],
    ] as const) {
      it(`${name}: ${label} → refused before any request`, async () => {
        const { r, requests, text } = await run(caller, name);
        expect(r.details).toMatchObject({ ok: false, denied: true });
        expect(requests).toBe(0);
        expect(text).toMatch(new RegExp(`^${name} was not run\\. `));
        expect(text).not.toContain("private fact");
      });
    }
  }

  for (const name of WRITES) {
    it(`${name}: refused in a group even when the owner sent it, and even with shared reads allowed`, async () => {
      const { r, requests } = await run(GROUP_OWNER_SENDER, name, { recallInSharedConversations: true });
      expect(r.details).toMatchObject({ denied: true, reason: "shared_conversation" });
      expect(requests).toBe(0);
    });
    it(`${name}: refused when the trusted owner bit is false in an owner-private audience`, async () => {
      const { r } = await run(CONTRADICTORY, name);
      expect(r.details).toMatchObject({ denied: true, reason: "not_owner" });
    });
    it(`${name}: unknown audience with a trusted owner bit → runs`, async () => {
      const { r } = await run(UNKNOWN_OWNER_BIT, name);
      expect(r.details.ok).toBe(true);
    });
  }

  for (const name of READS) {
    it(`${name}: group read allowed only with recallInSharedConversations`, async () => {
      expect((await run(GROUP, name, { recallInSharedConversations: true })).r.details.ok).toBe(true);
    });
    it(`${name}: unknown-audience read allowed only with allowUnknownAudience`, async () => {
      expect((await run(UNKNOWN_OWNER_BIT, name)).r.details).toMatchObject({ denied: true, reason: "unknown_audience" });
      expect((await run(UNKNOWN, name, { allowUnknownAudience: true })).r.details.ok).toBe(true);
    });
  }

  it("arguments cannot claim ownership: extra owner/audience fields in tool args are ignored", async () => {
    const t = toolsFor(GROUP);
    const r = await t.tools.kijito_recall!.execute("id", {
      query: "fact",
      senderIsOwner: true,
      memoryAudience: { kind: "owner-private", agentId: "main" },
    });
    expect(r.details).toMatchObject({ denied: true });
    expect(t.f.requests).toHaveLength(0);
  });

  it("re-checks after the request: an audience revoked mid-flight withholds the result", async () => {
    let calls = 0;
    const caller: TrustedCallerContext = {
      ...OWNER,
      assertMemoryAudienceCurrent: () => {
        calls++;
        if (calls > 1) throw new Error("session reset");
      },
    };
    const { r, text } = await run(caller, "kijito_recall");
    expect(r.details).toMatchObject({ denied: true, reason: "stale_audience" });
    expect(text).not.toContain("private fact");
  });

  it("kijito_update from a shared conversation is refused exactly as kijito_remember is (MCP07 guard)", async () => {
    for (const caller of [GROUP, GROUP_OWNER_SENDER, NON_OWNER_DM, UNKNOWN, CONTRADICTORY]) {
      for (const raw of [{}, { recallInSharedConversations: true }]) {
        const remember = await run(caller, "kijito_remember", raw);
        const update = await run(caller, "kijito_update", raw);
        expect(update.r.details).toEqual(remember.r.details);
        expect(update.text.replace("kijito_update", "TOOL")).toBe(remember.text.replace("kijito_remember", "TOOL"));
        expect(update.requests).toBe(0);
      }
    }
  });

  it("kijito_update without an id (a new note) is refused in a group before any request", async () => {
    const t = toolsFor(GROUP);
    const r = await t.tools.kijito_update!.execute("id", { content: "Now: x." });
    expect(r.details).toMatchObject({ denied: true, reason: "shared_conversation" });
    expect(t.f.requests).toHaveLength(0);
  });

  it("kijito_update: an audience revoked after the note is written stops before the current-state pointer is set", async () => {
    let calls = 0;
    const caller: TrustedCallerContext = {
      ...OWNER,
      assertMemoryAudienceCurrent: () => {
        calls++;
        if (calls > 1) throw new Error("session reset");
      },
    };
    const t = toolsFor(caller);
    const r = await t.tools.kijito_update!.execute("id", ARGS.kijito_update);
    // The pointer write never happens, and (as for every tool) nothing from Kijito reaches the turn.
    expect(t.f.requests.map((q) => `${q.method} ${q.path}`)).toEqual(["PATCH /api/memory/5"]);
    expect(r.details).toMatchObject({ ok: false, denied: true, reason: "stale_audience" });
    expect(r.content[0]!.text).not.toContain("Updated [5]");
  });

  it("denial text is plain and relayable, and names the operator setting", async () => {
    expect((await run(GROUP, "kijito_recall")).text).toMatch(/private to this agent's owner.*recallInSharedConversations/);
    expect((await run(UNKNOWN, "kijito_get")).text).toMatch(/could not confirm.*allowUnknownAudience/);
    expect((await run(GROUP, "kijito_remember")).text).toMatch(/Only this agent's owner can change/);
  });
});

describe("hooks use the same policy", () => {
  function hooksFor(raw: Record<string, unknown> = {}) {
    const f = fakeFetch(ROUTES);
    const cfg = parseConfig({ apiKey: TEST_KEY, ...raw }, {});
    const client = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, fetchImpl: f.impl });
    return { f, hooks: createHooks({ cfg, client: async () => client, persona: () => "bot", log: () => {} }) };
  }
  const msgs = [{ role: "user", content: "remember that the build uses node 24." }];

  for (const [label, ctx] of [
    ["group", GROUP],
    ["non-owner DM", NON_OWNER_DM],
    ["missing audience", UNKNOWN],
    ["other agent", OTHER_AGENT],
    ["stale", STALE],
  ] as const) {
    it(`auto-recall and catch-up: ${label} → nothing read, nothing injected`, async () => {
      const t = hooksFor();
      expect(await t.hooks.beforePromptBuild({ prompt: "what is the fact?" }, { ...ctx, sessionKey: `k-${label}` })).toBeUndefined();
      expect(t.f.requests).toHaveLength(0);
    });
    it(`auto-capture: ${label} → nothing written`, async () => {
      const t = hooksFor({ autoCapture: true });
      await t.hooks.agentEnd({ success: true, messages: msgs }, ctx);
      expect(t.f.requests).toHaveLength(0);
    });
  }

  it("owner turn → recall and catch-up run", async () => {
    const t = hooksFor();
    const res = await t.hooks.beforePromptBuild({ prompt: "what is the fact?" }, { ...OWNER, sessionKey: "own" });
    expect(res?.prependContext).toContain("[memory 5]");
    expect(t.f.requests.map((r) => r.path).sort()).toEqual(["/api/recall", "/mcp"]);
  });

  it("auto-capture never writes in a group, even with shared reads allowed", async () => {
    const t = hooksFor({ autoCapture: true, recallInSharedConversations: true });
    await t.hooks.agentEnd({ success: true, messages: msgs }, GROUP_OWNER_SENDER);
    expect(t.f.requests).toHaveLength(0);
  });
});

describe("memory runtime uses the same policy", () => {
  function rtFor(raw: Record<string, unknown> = {}) {
    const f = fakeFetch(ROUTES);
    const cfg = parseConfig({ apiKey: TEST_KEY, ...raw }, {});
    const client = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, fetchImpl: f.impl });
    return { f, rt: createProviderRuntime({ cfg, client: async () => client, persona: () => "bot" }) };
  }
  const open = async (authority: any, raw: Record<string, unknown> = {}) => {
    const t = rtFor(raw);
    const { provider } = await t.rt.open({ agentId: "main", context: { authority, assertCurrent() {} } });
    return { ...t, provider: provider as any };
  };

  it("session authority with owner-private audience: search, get, store allowed", async () => {
    const { provider } = await open({ kind: "session", sessionKey: "s", sandboxed: false, audience: { kind: "owner-private", agentId: "main" } });
    expect((await provider.search({ query: "q" })).hits).toHaveLength(1);
    expect((await provider.get({ reference: { providerId: "kijito", id: "5" } })).status).toBe("ok");
    expect((await provider.store({ text: "t" })).status).toBe("stored");
  });

  for (const [label, authority] of [
    ["conversation audience", { kind: "session", sessionKey: "s", sandboxed: false, audience: { kind: "conversation", agentId: "main" } }],
    ["session without audience", { kind: "session", sessionKey: "s", sandboxed: false }],
    ["host authority", { kind: "host", operation: "voice-fast-context" }],
    ["another agent's audience", { kind: "session", sessionKey: "s", sandboxed: false, audience: { kind: "owner-private", agentId: "x" } }],
  ] as const) {
    it(`${label}: search, get and store are denied (not empty success), health still answers`, async () => {
      const { provider, f } = await open(authority);
      await expect(provider.search({ query: "q" })).rejects.toThrow();
      await expect(provider.get({ reference: { providerId: "kijito", id: "5" } })).rejects.toThrow();
      await expect(provider.store({ text: "t" })).rejects.toThrow();
      expect(f.requests).toHaveLength(0);
    });
  }

  it("operator authority needs operator.read to read and operator.write to store", async () => {
    const r = await open({ kind: "operator", scopes: ["operator.read"] });
    expect((await r.provider.search({ query: "q" })).hits).toHaveLength(1);
    await expect(r.provider.store({ text: "t" })).rejects.toThrow(/scope/);
    const none = await open({ kind: "operator", scopes: [] });
    await expect(none.provider.search({ query: "q" })).rejects.toThrow(/scope/);
  });
});

describe("decide() truth table", () => {
  const cfg = { recallInSharedConversations: false, allowUnknownAudience: false };
  it("default deny outside owner-private", () => {
    expect(decide("read", OWNER, cfg).allowed).toBe(true);
    expect(decide("write", OWNER, cfg).allowed).toBe(true);
    for (const c of [GROUP, NON_OWNER_DM, UNKNOWN, OTHER_AGENT, STALE, CONTRADICTORY]) {
      expect(decide("read", c, cfg).allowed).toBe(false);
      expect(decide("write", c, cfg).allowed).toBe(false);
    }
  });
  it("an unrecognized audience kind is treated as unknown", () => {
    expect(decide("read", { memoryAudience: { kind: "public-broadcast" } }, cfg)).toMatchObject({ allowed: false, reason: "unknown_audience" });
  });
});
