// `openclaw kijito init`: sign the agent up (or verify an existing key), store the
// key the way OpenClaw stores plugin secrets, select the memory slot, then prove
// memory works with one remember + recall round trip on the account.
//
// The key is written to a 0600 file under the OpenClaw state directory and the
// plugin config points at it with a `file` SecretRef, so the key never sits in
// openclaw.json and never appears in output or logs.

import * as fs from "node:fs";
import * as path from "node:path";
import { KijitoClient, KijitoError, DEFAULT_BASE_URL, BASE_URL_RULE, firstMemoryId, isAllowedBaseUrl, type KijitoClientOptions } from "./client.js";
import { FALLBACK_PERSONA, PLUGIN_ID, SETUP_RECORD_TAG, agentDisplayName, resolvePersona, sanitizePersona, type KijitoPluginConfig } from "./config.js";
import { redact } from "./redact.js";

export const KEY_FILE_NAME = "kijito-api-key";
export const SECRET_PROVIDER_ALIAS = "kijito-key";
export const SIGNUP_REF = "openclaw";

export interface InitOptions {
  name?: string;
  email?: string;
  baseUrl?: string;
  json?: boolean;
  ref?: string;
}

/** A minimal structural view of the OpenClaw config this command edits. */
export type ConfigDraft = Record<string, any>;

export interface InitDeps {
  pluginConfig: KijitoPluginConfig;
  hostConfig: unknown;
  stateDir: string;
  defaultAgentId?: string;
  mutateConfig: (mutate: (draft: ConfigDraft) => void) => Promise<void>;
  makeClient?: (opts: KijitoClientOptions) => KijitoClient;
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface InitResult {
  exitCode: number;
  status:
    | "signed_up"
    | "verified"
    | "key_rejected"
    | "unreachable"
    | "signup_refused"
    | "config_write_failed"
    | "invalid_input"
    | "roundtrip_failed";
}

export const CLAIM_SENTENCE =
  "Open this link to claim the Kijito account: the account is kept, claimed or not, and claiming adds a password, " +
  "recovery codes and the web dashboard.";
export const NEXT_STEP = "Next: start a new session (/new) and ask your agent what it remembers.";
export const IMPORT_GUIDE_URL = "https://kijito.ai/docs/import";
export const IMPORT_LINE = `Already keep notes in a file such as MEMORY.md? ${IMPORT_GUIDE_URL} shows how to move them into Kijito.`;
/**
 * The first memory init saves and recalls. Stable text per persona, saved idempotently: running init
 * again reuses it. It names the persona because recall is account-wide, so agents sharing an account
 * each find their own copy.
 */
export function firstMemory(persona: string): string {
  return (
    `Kijito memory was set up for this OpenClaw agent (persona "${persona}"): ` +
    "`openclaw kijito init` saved this memory and recalled it to check that memory works."
  );
}

type RoundTrip = { ok: true; id: string; existing: boolean } | { ok: false; message: string; status?: number; kind?: string };

/** One remember + one recall on the account. Succeeds only when the recall returns the saved memory. */
async function roundTrip(client: KijitoClient, persona: string): Promise<RoundTrip> {
  const text = firstMemory(persona);
  let reply: string;
  try {
    // Tagged as Kijito's setup records are, so Kijito never counts it as the person's own first memory.
    reply = await client.remember({ content: text, persona, idempotent: true, tags: [SETUP_RECORD_TAG] }, { timeoutMs: 20_000 });
  } catch (err) {
    return { ok: false, message: `Could not save a first memory: ${errMessage(err)}`, ...errFacts(err) };
  }
  const id = firstMemoryId(reply);
  if (!id) return { ok: false, message: "Kijito's reply to the first save named no memory id." };
  // An exact repeat (init run again) is not saved twice; Kijito returns the memory already saved.
  const existing = /^\s*Deduplicated\b/.test(reply);
  try {
    const items = await client.recall({ query: text, persona, limit: 10 }, { timeoutMs: 20_000 });
    if (!items.some((i) => String(i.id) === id)) {
      return { ok: false, message: `Saved memory #${id}, but recalling it did not find it.` };
    }
  } catch (err) {
    return { ok: false, message: `Saved memory #${id}, but recalling it failed: ${errMessage(err)}`, ...errFacts(err) };
  }
  return { ok: true, id, existing };
}

function errFacts(err: unknown): { status?: number; kind?: string } {
  return err instanceof KijitoError ? { ...(err.status ? { status: err.status } : {}), kind: err.kind } : {};
}

/** What to do about a failed round trip. Only a server error or a timeout is worth simply retrying. */
export function roundTripAdvice(failure: { status?: number; kind?: string }): string {
  const { status, kind } = failure;
  if (status === 401) {
    return `Kijito refused the API key: create a new key at https://kijito.ai/account and set it as KIJITO_API_KEY or plugins.entries.${PLUGIN_ID}.config.apiKey.`;
  }
  if (status === 403) {
    return (
      "The API key is not allowed to save or recall memories (it needs the memory.read and memory.write scopes), " +
      "or the account is suspended: check both at https://kijito.ai/account."
    );
  }
  if (status === 402) return "The account's plan does not allow this right now: see https://kijito.ai/account.";
  if ((status !== undefined && status >= 500) || kind === "timeout") return "Run `openclaw kijito init` again in a minute to retry.";
  return "`openclaw kijito status` checks the connection.";
}

function payoffLines(proof: { id: string; existing: boolean }): string[] {
  return [
    proof.existing
      ? `Memory #${proof.id} is saved (from an earlier run). Your next session will recall it.`
      : `Saved memory #${proof.id}. Your next session will recall it.`,
    NEXT_STEP,
    IMPORT_LINE,
  ];
}

/** A new sign-up whose round trip failed: the account and key exist, but memory is not proven. Exit 1. */
function roundTripFailure(deps: InitDeps, opts: InitOptions, failure: Extract<RoundTrip, { ok: false }>, extra: Record<string, unknown> = {}): InitResult {
  const text = `${redact(failure.message)} Memory is not confirmed yet. ${roundTripAdvice(failure)}`;
  if (opts.json) deps.out(JSON.stringify({ ok: false, status: "roundtrip_failed", ...extra, error: text }));
  else deps.err(text);
  return { exitCode: 1, status: "roundtrip_failed" };
}

/**
 * A key that was already configured works, and the config change is made, but the round trip failed:
 * a warning, exit 0. A provisioning step such as `openclaw kijito init && openclaw gateway` goes on.
 */
function roundTripWarning(deps: InitDeps, opts: InitOptions, failure: Extract<RoundTrip, { ok: false }>, extra: Record<string, unknown>): InitResult {
  const warning = `${redact(failure.message)} Kijito is connected, but memory is not confirmed yet. ${roundTripAdvice(failure)}`;
  if (opts.json) deps.out(JSON.stringify({ ok: true, status: "verified", ...extra, memory_check: "failed", warning }));
  else deps.err(`Warning: ${warning}`);
  return { exitCode: 0, status: "verified" };
}

export async function runInit(opts: InitOptions, deps: InitDeps): Promise<InitResult> {
  const makeClient = deps.makeClient ?? ((o: KijitoClientOptions) => new KijitoClient(o));
  const baseUrl = normalizeBaseUrl(opts.baseUrl) ?? deps.pluginConfig.baseUrl ?? DEFAULT_BASE_URL;
  if (opts.baseUrl && !normalizeBaseUrl(opts.baseUrl)) {
    return fail(deps, opts, "invalid_input", `--base-url: ${BASE_URL_RULE}`);
  }
  if (opts.email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(opts.email)) {
    return fail(deps, opts, "invalid_input", "--email does not look like an email address.");
  }

  // ---- an existing key: verify it with one cheap authenticated call ----
  if (deps.pluginConfig.apiKey) {
    const client = makeClient({ baseUrl, apiKey: deps.pluginConfig.apiKey, timeoutMs: 10_000 });
    try {
      await client.verifyKey();
    } catch (err) {
      if (err instanceof KijitoError && (err.status === 401 || err.status === 403)) {
        return fail(
          deps,
          opts,
          "key_rejected",
          `The configured Kijito API key was refused (${err.status}). Remove plugins.entries.${PLUGIN_ID}.config.apiKey ` +
            "(and KIJITO_API_KEY from the environment) to sign up again, or create a new key at https://kijito.ai/account.",
        );
      }
      return fail(deps, opts, "unreachable", `Could not verify the Kijito API key: ${errMessage(err)}`);
    }
    let slotNote = "";
    try {
      const changed = await ensureSelected(deps, undefined, undefined, baseUrl);
      if (changed) slotNote = " Kijito is now the selected memory plugin.";
    } catch (err) {
      return fail(deps, opts, "config_write_failed", `The key works, but the config could not be updated: ${errMessage(err)}`);
    }
    const connected = `Kijito is connected: the configured API key works.${slotNote}`;
    if (!opts.json) deps.out(connected);
    const proof = await roundTrip(client, resolvePersona(deps.pluginConfig, deps.hostConfig, deps.defaultAgentId));
    if (!proof.ok) return roundTripWarning(deps, opts, proof, { keySource: deps.pluginConfig.apiKeySource });
    if (opts.json) {
      deps.out(
        JSON.stringify({
          ok: true,
          status: "verified",
          keySource: deps.pluginConfig.apiKeySource,
          memory_id: proof.id,
          next_step: NEXT_STEP,
          import_guide: IMPORT_GUIDE_URL,
        }),
      );
    } else {
      for (const line of payoffLines(proof)) deps.out(line);
    }
    return { exitCode: 0, status: "verified" };
  }

  if (deps.pluginConfig.apiKeySource === "unresolved-ref") {
    return fail(
      deps,
      opts,
      "key_rejected",
      `plugins.entries.${PLUGIN_ID}.config.apiKey is a SecretRef that did not resolve. Fix the secret provider, or remove the ref to sign up again.`,
    );
  }

  // ---- no key: sign the agent up ----
  const agentName = pickAgentName(opts.name, deps);
  if (agentName.length > 64 || agentName.includes("@")) {
    return fail(deps, opts, "invalid_input", "The agent name must be 1 to 64 characters and contain no '@'.");
  }
  const persona = deps.pluginConfig.persona ?? sanitizePersona(agentName);
  const client = makeClient({ baseUrl, timeoutMs: 20_000 });

  let signup;
  try {
    signup = await client.signup(agentName, opts.ref ?? SIGNUP_REF, opts.email);
  } catch (err) {
    return fail(deps, opts, "signup_refused", signupRefusal(err));
  }

  // Save the key first: if the config write fails, the account is still recoverable.
  const keyPath = path.join(deps.stateDir, "secrets", KEY_FILE_NAME);
  try {
    writeSecretFile(keyPath, signup.api_key);
  } catch (err) {
    return fail(deps, opts, "config_write_failed", `Signed up, but the key could not be saved: ${errMessage(err)}`);
  }
  try {
    await ensureSelected(deps, keyPath, persona, baseUrl);
  } catch (err) {
    return fail(
      deps,
      opts,
      "config_write_failed",
      `Signed up and saved the key to ${keyPath}, but the OpenClaw config could not be updated: ${errMessage(err)}`,
    );
  }

  // Human-facing output: the claim URL and one sentence first, then the proof that memory works.
  const claim = {
    claim_url: signup.claim_url,
    persona,
    claim_email_sent: signup.claim_email_sent === true,
    message: CLAIM_SENTENCE,
  };
  if (!opts.json) {
    deps.out(signup.claim_url);
    deps.out(CLAIM_SENTENCE);
  }
  const keyed = makeClient({ baseUrl, apiKey: signup.api_key, timeoutMs: 20_000 });
  const proof = await roundTrip(keyed, persona);
  if (!proof.ok) return roundTripFailure(deps, opts, proof, claim);
  if (opts.json) {
    deps.out(
      JSON.stringify({
        ok: true,
        status: "signed_up",
        ...claim,
        memory_id: proof.id,
        next_step: NEXT_STEP,
        import_guide: IMPORT_GUIDE_URL,
      }),
    );
  } else {
    for (const line of payoffLines(proof)) deps.out(line);
  }
  return { exitCode: 0, status: "signed_up" };
}

/**
 * Selects Kijito in the memory slot and enables it. With a key path, also points
 * the plugin's apiKey at it through a file SecretRef. Returns whether anything changed.
 */
async function ensureSelected(deps: InitDeps, keyPath: string | undefined, persona: string | undefined, baseUrl: string) {
  let changed = false;
  await deps.mutateConfig((draft) => {
    draft.plugins ??= {};
    draft.plugins.entries ??= {};
    const entry = (draft.plugins.entries[PLUGIN_ID] ??= {});
    if (entry.enabled !== true) {
      entry.enabled = true;
      changed = true;
    }
    entry.config ??= {};
    entry.hooks ??= {};
    // Auto-recall needs conversation access; an explicit operator choice is kept.
    if (entry.hooks.allowConversationAccess === undefined) {
      entry.hooks.allowConversationAccess = true;
      changed = true;
    }
    draft.plugins.slots ??= {};
    if (draft.plugins.slots.memory !== PLUGIN_ID) {
      draft.plugins.slots.memory = PLUGIN_ID;
      changed = true;
    }
    if (keyPath) {
      draft.secrets ??= {};
      draft.secrets.providers ??= {};
      draft.secrets.providers[SECRET_PROVIDER_ALIAS] = { source: "file", path: keyPath, mode: "singleValue" };
      entry.config.apiKey = { source: "file", provider: SECRET_PROVIDER_ALIAS, id: "value" };
      changed = true;
    }
    if (persona && !entry.config.persona) {
      entry.config.persona = persona;
      changed = true;
    }
    if (baseUrl !== DEFAULT_BASE_URL && entry.config.baseUrl !== baseUrl) {
      entry.config.baseUrl = baseUrl;
      changed = true;
    }
  });
  return changed;
}

/** Writes a secret to a file only the current user can read (0600, directory 0700). */
export function writeSecretFile(filePath: string, value: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeSync(fd, value);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
  fs.chmodSync(filePath, 0o600);
}

function pickAgentName(explicit: string | undefined, deps: InitDeps): string {
  if (explicit?.trim()) return explicit.trim();
  if (deps.pluginConfig.persona) return deps.pluginConfig.persona;
  const display = agentDisplayName(deps.hostConfig, deps.defaultAgentId);
  if (display) return display;
  const id = deps.defaultAgentId;
  if (id && id !== "main" && id !== "default") return id;
  return FALLBACK_PERSONA;
}

function signupRefusal(err: unknown): string {
  if (err instanceof KijitoError && err.kind === "http") {
    switch (err.status) {
      case 400:
        return "Kijito refused the sign-up request (400). Check --name and --email.";
      case 404:
        return "Kijito agent sign-up is switched off right now. Try again later, or create a key at https://kijito.ai/account.";
      case 409:
        return "That email already has a Kijito account. Sign in at https://kijito.ai/account, create an API key, and set it as KIJITO_API_KEY.";
      case 429:
        return "Too many Kijito sign-ups from this network just now. Wait an hour and run `openclaw kijito init` again.";
      case 503:
        return "Kijito sign-ups are closed or full for now. Try again later.";
      default:
        return `Kijito sign-up failed (${err.status ?? "no status"}). Try again later.`;
    }
  }
  return `Could not reach Kijito to sign up: ${errMessage(err)}`;
}

function fail(deps: InitDeps, opts: InitOptions, status: InitResult["status"], message: string): InitResult {
  const safe = redact(message);
  if (opts.json) deps.out(JSON.stringify({ ok: false, status, error: safe }));
  else deps.err(safe);
  return { exitCode: 1, status };
}

function errMessage(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}

function normalizeBaseUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const t = url.trim();
  return /^https?:\/\/[^\s/]+/.test(t) && isAllowedBaseUrl(t) ? t.replace(/\/+$/, "") : undefined;
}
