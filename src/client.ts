// Minimal Kijito REST + MCP client. No dependencies: uses the global fetch.
//
// Every request carries a browser User-Agent (Kijito's edge refuses some library
// defaults) and is bounded by a timeout. Errors never carry the API key: the key
// is only ever placed in the Authorization header, and error text is redacted.

import { redact, registerSecret } from "./redact.js";

export const DEFAULT_BASE_URL = "https://api.kijito.ai";

/** The one rule for where the key may be sent, said the same way everywhere it is enforced. */
export const BASE_URL_RULE = "The Kijito URL must use https:// (plain http:// is allowed only for localhost).";

/** https anywhere; plain http only to this machine (a local or self-hosted dev server), so the API
 *  key and memory text never cross a network unencrypted. Credentials in the URL are refused. */
export function isAllowedBaseUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol !== "http:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

/** A fixed, locally written message for an HTTP failure. Kijito's own error text, message and code
 *  never reach the model: they are remote data, and an error path is no place to relay remote text. */
export function httpErrorMessage(status: number): string {
  const what =
    status === 400 || status === 422
      ? "the request was not accepted"
      : status === 401
        ? "the API key was refused"
        : status === 403
          ? "this key is not allowed to do that"
          : status === 404
            ? "not found"
            : status === 409
              ? "it conflicts with the current state"
              : status === 410
                ? "it no longer exists"
                : status === 413
                  ? "the request is too large"
                  : status === 429
                    ? "too many requests; try again later"
                    : status >= 500
                      ? "Kijito is unavailable right now; try again shortly"
                      : "the request failed";
  return `Kijito answered ${status}: ${what}`;
}
export const USER_AGENT = "Mozilla/5.0 (compatible; openclaw-kijito/0.1.8)";

export type KijitoErrorKind = "http" | "timeout" | "network" | "no_key" | "bad_response" | "invalid_input";

export class KijitoError extends Error {
  readonly kind: KijitoErrorKind;
  readonly status?: number;
  readonly code?: string;

  constructor(kind: KijitoErrorKind, message: string, opts: { status?: number; code?: string } = {}) {
    super(redact(message));
    this.name = "KijitoError";
    this.kind = kind;
    this.status = opts.status;
    this.code = opts.code;
  }
}

export interface KijitoClientOptions {
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface RecallItem {
  id: number | string;
  score?: number;
  content: string;
  owner?: string;
  importance?: number;
  created?: string;
  conflict_warning?: string;
  superseded_warning?: string;
  [key: string]: unknown;
}

export interface SignupResult {
  api_key: string;
  claim_url: string;
  next_step?: string;
  delete_after_idle_days?: number;
  claim_email_sent?: boolean;
  [key: string]: unknown;
}

export interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class KijitoClient {
  readonly baseUrl: string;
  private readonly baseUrlAllowed: boolean;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: KijitoClientOptions = {}) {
    this.baseUrl = (opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.baseUrlAllowed = isAllowedBaseUrl(this.baseUrl);
    this.apiKey = opts.apiKey || undefined;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    registerSecret(this.apiKey);
  }

  get hasKey(): boolean {
    return Boolean(this.apiKey);
  }

  // ---- account -----------------------------------------------------------

  /** Public: creates an account for an agent. Returns the one-time key and claim URL. */
  async signup(agentName: string, ref: string, humanEmail?: string, opts?: RequestOptions): Promise<SignupResult> {
    const body: Record<string, unknown> = { agent_name: agentName, ref };
    if (humanEmail) body.human_email = humanEmail;
    const data = await this.request<SignupResult>("POST", "/api/agent-signup", body, { ...opts, auth: false });
    if (!data || typeof data.api_key !== "string" || typeof data.claim_url !== "string") {
      throw new KijitoError("bad_response", "Kijito sign-up reply did not include an API key and claim URL");
    }
    registerSecret(data.api_key);
    return data;
  }

  /** Cheap authenticated call that proves the key works. */
  async verifyKey(opts?: RequestOptions): Promise<void> {
    await this.request("GET", "/api/auth/me", undefined, opts);
  }

  // ---- memory ------------------------------------------------------------

  async remember(
    args: { content: string; persona: string; importance?: number; idempotent?: boolean; tags?: string[] },
    opts?: RequestOptions,
  ): Promise<string> {
    const body: Record<string, unknown> = {
      content: args.content,
      persona: args.persona,
      // The persona comes from plugin config, never from the model, so the
      // first-write confirmation (a typo guard for model-typed names) is answered here.
      confirm_new_persona: true,
    };
    if (typeof args.importance === "number") body.importance = args.importance;
    if (args.idempotent) body.idempotent = true;
    if (args.tags?.length) body.tags = args.tags;
    return resultText(await this.request("POST", "/api/remember", body, opts));
  }

  async recall(
    args: { query: string; persona: string; limit?: number },
    opts?: RequestOptions,
  ): Promise<RecallItem[]> {
    const body = { query: args.query, persona: args.persona, limit: args.limit ?? 5 };
    const data = await this.request<{ result?: unknown }>("POST", "/api/recall", body, opts);
    const items = Array.isArray(data?.result) ? data.result : [];
    return items.filter(isRecallItem);
  }

  async get(id: string, persona: string, opts?: RequestOptions): Promise<string> {
    const path = `/api/memory/${encodeURIComponent(id)}?persona=${encodeURIComponent(persona)}`;
    return resultText(await this.request("GET", path, undefined, opts));
  }

  async correct(id: string, args: { content: string; persona: string }, opts?: RequestOptions): Promise<string> {
    const body = { content: args.content, persona: args.persona, confirm_new_persona: true };
    return resultText(await this.request("POST", `/api/memory/${encodeURIComponent(id)}/correct`, body, opts));
  }

  async fade(id: string, persona: string, opts?: RequestOptions): Promise<string> {
    return resultText(await this.request("POST", `/api/memory/${encodeURIComponent(id)}/fade`, { persona }, opts));
  }

  /** Edits a memory's text in place (REST PATCH /api/memory/{id}); Kijito checks it is the persona's own. */
  async update(id: string, args: { content: string; persona: string }, opts?: RequestOptions): Promise<string> {
    const body = { content: args.content, persona: args.persona };
    return resultText(await this.request("PATCH", `/api/memory/${encodeURIComponent(id)}`, body, opts));
  }

  /** Makes a memory the persona's current-state note, which kijito_startup shows first. */
  async setPointer(id: string, persona: string, opts?: RequestOptions): Promise<string> {
    const memoryId = Number(id);
    if (!/^\d{1,19}$/.test(id) || !Number.isSafeInteger(memoryId)) {
      throw new KijitoError("invalid_input", "A memory id is digits only, e.g. \"1234\".");
    }
    const body = { action: "set_pointer", persona, memory_id: memoryId };
    return resultText(await this.request("POST", "/api/persona/pointer", body, opts));
  }

  /** kijito_startup over MCP (stateless Streamable HTTP; plain JSON-RPC POST). */
  async startup(persona: string, opts?: RequestOptions): Promise<string> {
    const payload = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "kijito_startup", arguments: { persona } },
    };
    const raw = await this.request<unknown>("POST", "/mcp", payload, {
      ...opts,
      accept: "application/json, text/event-stream",
      rawText: true,
    });
    return parseMcpToolText(raw as string);
  }

  // ---- transport ---------------------------------------------------------

  private async request<T = unknown>(
    method: string,
    path: string,
    body: unknown,
    opts: RequestOptions & { auth?: boolean; accept?: string; rawText?: boolean } = {},
  ): Promise<T> {
    const auth = opts.auth !== false;
    // Fail closed before anything is sent: never fall back to another server, never send in clear.
    if (!this.baseUrlAllowed) throw new KijitoError("invalid_input", BASE_URL_RULE);
    if (auth && !this.apiKey) {
      throw new KijitoError("no_key", "No Kijito API key is configured. Run `openclaw kijito init`.");
    }
    const headers: Record<string, string> = {
      "User-Agent": USER_AGENT,
      Accept: opts.accept ?? "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (auth && this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    if (opts.signal?.aborted) {
      throw new KijitoError("network", "Kijito request was cancelled before it started");
    }
    const controller = new AbortController();
    // The deadline covers the WHOLE exchange (headers and body), not just the headers, so a
    // stalled or endless body cannot hold the gateway past timeoutMs.
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    const onOuterAbort = () => controller.abort(new Error("aborted"));
    opts.signal?.addEventListener("abort", onOuterAbort, { once: true });

    let response: Response;
    let text: string;
    try {
      try {
        response = await this.fetchImpl(this.baseUrl + path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (err) {
        if (controller.signal.aborted && !opts.signal?.aborted) {
          throw new KijitoError("timeout", `Kijito did not answer within ${timeoutMs} ms`);
        }
        throw new KijitoError("network", `Could not reach Kijito: ${describeError(err)}`);
      }
      try {
        text = await readBodyLimited(response, MAX_RESPONSE_BYTES, controller);
      } catch (err) {
        if (err instanceof KijitoError) throw err;
        if (controller.signal.aborted && !opts.signal?.aborted) {
          throw new KijitoError("timeout", `Kijito did not finish answering within ${timeoutMs} ms`);
        }
        throw new KijitoError("network", `Kijito reply could not be read: ${describeError(err)}`);
      }
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onOuterAbort);
    }

    if (!response.ok) {
      // Only the status is used. The body's error/message/code are remote text and are discarded
      // (a code is kept for program logic only when it is a plain token, and is never shown).
      const parsed = tryJson(text) as { code?: unknown } | undefined;
      const code = typeof parsed?.code === "string" && /^[a-z][a-z0-9_]{0,47}$/.test(parsed.code) ? parsed.code : undefined;
      throw new KijitoError("http", httpErrorMessage(response.status), { status: response.status, code });
    }
    if (opts.rawText) return text as T;
    const parsed = tryJson(text);
    if (parsed === undefined) {
      throw new KijitoError("bad_response", "Kijito reply was not JSON");
    }
    return parsed as T;
  }
}

// ---- helpers ---------------------------------------------------------------

/** Largest reply body the plugin will read (success and error bodies alike). Kijito replies are a
 * few KB; anything near this size is a fault or a hostile upstream, and is refused. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * Reads a response body as UTF-8 while counting bytes, without trusting Content-Length. Past
 * `maxBytes` it cancels the stream, aborts the request and throws. Runs under the caller's
 * AbortController, so the request deadline and caller cancellation apply to the body too.
 */
export async function readBodyLimited(response: Response, maxBytes: number, controller: AbortController): Promise<string> {
  const declared = Number(response.headers?.get?.("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    controller.abort(new Error("too_large"));
    try { await response.body?.cancel(); } catch { /* already closed */ }
    throw new KijitoError("bad_response", `Kijito reply is too large (${declared} bytes; limit ${maxBytes})`);
  }
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    // Test doubles and some runtimes without streams: fall back, still bounded after the fact.
    const t = await response.text();
    if (Buffer.byteLength(t, "utf8") > maxBytes) {
      throw new KijitoError("bad_response", `Kijito reply is too large (limit ${maxBytes} bytes)`);
    }
    return t;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let received = 0;
  let out = "";
  // Each read races the request's abort signal, so a deadline or a caller cancellation ends a
  // stalled body even if the underlying fetch does not tear the stream down itself.
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(controller.signal.reason ?? new Error("aborted"));
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {}); // handled by the race below; avoid an unhandled rejection
  try {
    for (;;) {
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error("aborted");
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        controller.abort(new Error("too_large"));
        throw new KijitoError("bad_response", `Kijito reply is too large (over ${maxBytes} bytes)`);
      }
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } catch (err) {
    try { await reader.cancel(); } catch { /* already closed */ }
    throw err;
  } finally {
    if (onAbort) controller.signal.removeEventListener("abort", onAbort);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}


function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    return cause instanceof Error ? `${err.message} (${cause.message})` : err.message;
  }
  return String(err);
}

function isRecallItem(value: unknown): value is RecallItem {
  return (
    !!value &&
    typeof value === "object" &&
    "id" in value &&
    typeof (value as { content?: unknown }).content === "string"
  );
}

/** Most Kijito REST replies are `{ "result": "<text>" }`; return that text. */
export function resultText(data: unknown): string {
  if (data && typeof data === "object" && "result" in data) {
    const result = (data as { result: unknown }).result;
    return typeof result === "string" ? result : JSON.stringify(result);
  }
  return typeof data === "string" ? data : JSON.stringify(data);
}

/** Pulls the text of an MCP tools/call result out of a JSON or SSE body. */
export function parseMcpToolText(raw: string): string {
  const candidates: unknown[] = [];
  const direct = tryJson(raw);
  if (direct !== undefined) {
    candidates.push(direct);
  } else {
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const parsed = tryJson(line.slice(5).trim());
        if (parsed !== undefined) candidates.push(parsed);
      }
    }
  }
  for (const msg of candidates) {
    const m = msg as { result?: { content?: unknown; isError?: boolean }; error?: { code?: unknown } };
    if (m?.error) {
      const code = Number.isInteger(m.error.code) ? ` ${m.error.code}` : "";
      throw new KijitoError("bad_response", `Kijito MCP error${code}`);
    }
    const content = m?.result?.content;
    if (Array.isArray(content)) {
      const text = content
        .filter((c): c is { type: string; text: string } => !!c && (c as { type?: unknown }).type === "text")
        .map((c) => c.text)
        .join("\n");
      if (m.result?.isError) throw new KijitoError("http", "Kijito could not run the catch-up");
      return text;
    }
  }
  throw new KijitoError("bad_response", "Kijito MCP reply had no tool result");
}

/** Extracts the first `[123]`-style memory id from a Kijito reply text. */
export function firstMemoryId(text: string): string | undefined {
  const m = /\[(\d{1,19})\]/.exec(text) ?? /\bid[:= ]+(\d{1,19})\b/i.exec(text);
  return m?.[1];
}
