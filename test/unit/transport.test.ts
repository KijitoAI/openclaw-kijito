import { describe, expect, it } from "vitest";
import { KijitoClient, MAX_RESPONSE_BYTES } from "../../src/client.js";
import { TEST_KEY } from "./helpers.js";

// ClawScan MCP05 (0.1.2): the request deadline must cover the body, and body size must be bounded.

function streamResponse(chunks: Uint8Array[], opts: { stall?: boolean; status?: number; headers?: Record<string, string> } = {}) {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (i < chunks.length) { ctrl.enqueue(chunks[i++]!); return; }
      if (opts.stall) return new Promise<void>(() => {}); // never resolves: a stalled body
      ctrl.close();
    },
  });
  return new Response(body, { status: opts.status ?? 200, headers: opts.headers ?? { "content-type": "application/json" } });
}

function fetchReturning(make: (signal: AbortSignal) => Response) {
  return (async (_url: string, init: RequestInit) => make(init.signal as AbortSignal)) as unknown as typeof fetch;
}

const enc = new TextEncoder();

describe("transport limits (MCP05)", () => {
  it("times out when headers arrive but the body stalls", async () => {
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, timeoutMs: 150,
      fetchImpl: fetchReturning(() => streamResponse([enc.encode('{"result":')], { stall: true })) });
    const t0 = Date.now();
    await expect(c.recall({ query: "q", persona: "p" })).rejects.toMatchObject({ kind: "timeout" });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("refuses an oversized streamed body without Content-Length", async () => {
    const chunk = new Uint8Array(256 * 1024).fill(97);
    const n = Math.ceil(MAX_RESPONSE_BYTES / chunk.byteLength) + 2;
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, timeoutMs: 5000,
      fetchImpl: fetchReturning(() => streamResponse(Array.from({ length: n }, () => chunk))) });
    await expect(c.recall({ query: "q", persona: "p" })).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("refuses an oversized error body too", async () => {
    const chunk = new Uint8Array(512 * 1024).fill(98);
    const n = Math.ceil(MAX_RESPONSE_BYTES / chunk.byteLength) + 2;
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, timeoutMs: 5000,
      fetchImpl: fetchReturning(() => streamResponse(Array.from({ length: n }, () => chunk), { status: 500 })) });
    await expect(c.recall({ query: "q", persona: "p" })).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("refuses up front when Content-Length is over the limit", async () => {
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, timeoutMs: 5000,
      fetchImpl: fetchReturning(() => streamResponse([enc.encode("{}")], { headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } })) });
    await expect(c.recall({ query: "q", persona: "p" })).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("stops reading when the caller cancels after headers", async () => {
    const outer = new AbortController();
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY, timeoutMs: 5000,
      fetchImpl: fetchReturning(() => { setTimeout(() => outer.abort(), 50); return streamResponse([enc.encode("{")], { stall: true }); }) });
    const t0 = Date.now();
    await expect(c.recall({ query: "q", persona: "p" }, { signal: outer.signal })).rejects.toMatchObject({ kind: "network" });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("does not start a request whose signal is already aborted", async () => {
    let called = false;
    const outer = new AbortController(); outer.abort();
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY,
      fetchImpl: (async () => { called = true; return new Response("{}"); }) as unknown as typeof fetch });
    await expect(c.recall({ query: "q", persona: "p" }, { signal: outer.signal })).rejects.toMatchObject({ kind: "network" });
    expect(called).toBe(false);
  });

  it("still reads a normal reply", async () => {
    const c = new KijitoClient({ baseUrl: "https://k.test", apiKey: TEST_KEY,
      fetchImpl: fetchReturning(() => streamResponse([enc.encode('{"result":[{"id":7,"content":"x"}]}')])) });
    const items = await c.recall({ query: "q", persona: "p" });
    expect(items.map((i) => i.id)).toEqual([7]);
  });
});
