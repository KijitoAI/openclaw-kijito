// Test helpers: a scriptable fake fetch that records every request.

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: any;
}

export type Route = (req: RecordedRequest) => Response | Promise<Response> | "hang" | "network-error";

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export const TEST_KEY = "kjt_TESTKEY_abcdefghijklmnopqrstuvwxyz0123456789";
export const TEST_CLAIM_SECRET = "kjc_CLAIMSECRET_abcdefghijklmnop0123456789";

export function fakeFetch(routes: Record<string, Route>) {
  const requests: RecordedRequest[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const u = new URL(url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
    const req: RecordedRequest = {
      method: init?.method ?? "GET",
      url,
      path: u.pathname,
      headers,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    requests.push(req);
    const route = routes[`${req.method} ${req.path}`] ?? routes[req.path];
    if (!route) return json(404, { error: "no route in test", code: "not_found" });
    const result = await route(req);
    if (result === "network-error") throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
    if (result === "hang") {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
      });
    }
    return result;
  }) as typeof fetch;
  return { impl, requests };
}

export function captureLog() {
  const lines: string[] = [];
  return { lines, log: (l: string) => lines.push(l) };
}
