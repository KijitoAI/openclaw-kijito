import { describe, expect, it } from "vitest";
import { KijitoClient, KijitoError, firstMemoryId, parseMcpToolText } from "../../src/client.js";
import { TEST_KEY, fakeFetch, json } from "./helpers.js";

describe("KijitoClient transport", () => {
  it("sends a browser User-Agent and the bearer key, and JSON bodies", async () => {
    const f = fakeFetch({ "POST /api/remember": () => json(200, { result: "Stored [42]." }) });
    const c = new KijitoClient({ baseUrl: "https://k.test/", apiKey: TEST_KEY, fetchImpl: f.impl });
    const text = await c.remember({ content: "A fact.", persona: "bot", importance: 0.5 });
    expect(text).toBe("Stored [42].");
    const r = f.requests[0]!;
    expect(r.url).toBe("https://k.test/api/remember");
    expect(r.headers["user-agent"]).toMatch(/^Mozilla\/5\.0/);
    expect(r.headers.authorization).toBe(`Bearer ${TEST_KEY}`);
    expect(r.body).toEqual({ content: "A fact.", persona: "bot", importance: 0.5, confirm_new_persona: true });
  });

  it("does not send a key on sign-up", async () => {
    const f = fakeFetch({
      "POST /api/agent-signup": () => json(201, { api_key: TEST_KEY, claim_url: "https://kijito.ai/claim#kjc_x" }),
    });
    const c = new KijitoClient({ baseUrl: "https://k.test", fetchImpl: f.impl });
    await c.signup("bot", "openclaw");
    expect(f.requests[0]!.headers.authorization).toBeUndefined();
    expect(f.requests[0]!.body).toEqual({ agent_name: "bot", ref: "openclaw" });
  });

  it("refuses authenticated calls without a key, before any request", async () => {
    const f = fakeFetch({});
    const c = new KijitoClient({ baseUrl: "https://k.test", fetchImpl: f.impl });
    await expect(c.recall({ query: "q", persona: "p" })).rejects.toMatchObject({ kind: "no_key" });
    expect(f.requests).toHaveLength(0);
  });

  it("maps HTTP errors to KijitoError with status and code", async () => {
    const f = fakeFetch({ "POST /api/recall": () => json(403, { error: "missing scope", code: "capability_required" }) });
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, fetchImpl: f.impl });
    const err = await c.recall({ query: "q", persona: "p" }).catch((e) => e);
    expect(err).toBeInstanceOf(KijitoError);
    expect(err).toMatchObject({ kind: "http", status: 403, code: "capability_required" });
    expect(err.message).toContain("403");
  });

  it("times out a hanging request", async () => {
    const f = fakeFetch({ "POST /api/recall": () => "hang" });
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, fetchImpl: f.impl });
    const started = Date.now();
    const err = await c.recall({ query: "q", persona: "p" }, { timeoutMs: 150 }).catch((e) => e);
    expect(err).toMatchObject({ kind: "timeout" });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("reports network errors", async () => {
    const f = fakeFetch({ "GET /api/auth/me": () => "network-error" });
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, fetchImpl: f.impl });
    await expect(c.verifyKey()).rejects.toMatchObject({ kind: "network" });
  });

  it("never puts the key in an error message, even if the server echoes it", async () => {
    const f = fakeFetch({ "POST /api/recall": () => json(500, { error: `bad token ${TEST_KEY}` }) });
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, fetchImpl: f.impl });
    const err = await c.recall({ query: "q", persona: "p" }).catch((e) => e);
    expect(err.message).not.toContain(TEST_KEY);
    expect(err.message).toContain("[redacted]");
  });

  it("filters recall results to well-formed items", async () => {
    const f = fakeFetch({
      "POST /api/recall": () => json(200, { result: [{ id: 1, content: "a", score: 0.9 }, { id: 2 }, "junk"] }),
    });
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, fetchImpl: f.impl });
    const items = await c.recall({ query: "q", persona: "p", limit: 3 });
    expect(items.map((i) => i.id)).toEqual([1]);
    expect(f.requests[0]!.body).toEqual({ query: "q", persona: "p", limit: 3 });
  });
});

describe("MCP and id parsing", () => {
  it("parses a JSON tools/call result", () => {
    const raw = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "hello" }] } });
    expect(parseMcpToolText(raw)).toBe("hello");
  });
  it("parses an SSE tools/call result", () => {
    const raw = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "sse" }] } })}\n\n`;
    expect(parseMcpToolText(raw)).toBe("sse");
  });
  it("surfaces an MCP error", () => {
    expect(() => parseMcpToolText(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "nope" } }))).toThrow(/nope/);
  });
  it("finds the first memory id", () => {
    expect(firstMemoryId("Stored memory [12345] under bot")).toBe("12345");
    expect(firstMemoryId("nothing")).toBeUndefined();
  });
});
