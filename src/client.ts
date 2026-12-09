// Minimal Kijito REST + MCP client. No dependencies: uses the global fetch.
//
// Every request carries a browser User-Agent (Kijito's edge refuses some library
// defaults) and is bounded by a timeout. Errors never carry the API key: the key
// is only ever placed in the Authorization header, and error text is redacted.

import { redact, registerSecret } from "./redact.js";

export const DEFAULT_BASE_URL = "https://api.kijito.ai";
export const USER_AGENT = "Mozilla/5.0 (compatible; openclaw-kijito/0.1.2)";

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
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: KijitoClientOptions = {}) {
    this.baseUrl = (opts.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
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
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    const onOuterAbort = () => controller.abort(new Error("aborted"));
    opts.signal?.addEventListener("abort", onOuterAbort, { once: true });

    let response: Response;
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
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onOuterAbort);
    }

    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      throw new KijitoError("network", `Kijito reply could not be read: ${describeError(err)}`);
    }

    if (!response.ok) {
      const parsed = tryJson(text) as { error?: unknown; code?: unknown; message?: unknown } | undefined;
      const code = typeof parsed?.code === "string" ? parsed.code : undefined;
      const message =
        typeof parsed?.error === "string"
          ? parsed.error
          : typeof parsed?.message === "string"
            ? parsed.message
            : text.slice(0, 200) || response.statusText;
      throw new KijitoError("http", `Kijito answered ${response.status}${code ? ` ${code}` : ""}: ${message}`, {
        status: response.status,
        code,
      });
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
    const m = msg as { result?: { content?: unknown; isError?: boolean }; error?: { message?: string } };
    if (m?.error) throw new KijitoError("bad_response", `Kijito MCP error: ${m.error.message ?? "unknown"}`);
    const content = m?.result?.content;
    if (Array.isArray(content)) {
      const text = content
        .filter((c): c is { type: string; text: string } => !!c && (c as { type?: unknown }).type === "text")
        .map((c) => c.text)
        .join("\n");
      if (m.result?.isError) throw new KijitoError("http", `Kijito startup failed: ${text.slice(0, 300)}`);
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
