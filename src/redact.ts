// Keeps Kijito credentials out of anything this plugin logs, prints or returns.
//
// A Kijito API key starts `kjt_`, a claim secret `kjc_`. Both are replaced by a
// fixed marker wherever they appear, and any extra literal secrets the caller
// registers (for example a key that does not follow the prefix convention) are
// replaced too.

const PREFIXED_SECRET = /\b(kjt|kjc)_[A-Za-z0-9_\-.~+/=]{4,}/g;
const CLAIM_FRAGMENT = /(claim#)[^\s"'<>]+/g;

const extraSecrets = new Set<string>();

/** Registers a literal value to be redacted from every later `redact()` call. */
export function registerSecret(value: string | undefined | null): void {
  if (typeof value === "string" && value.length >= 8) extraSecrets.add(value);
}

/** Test hook: forget registered literal secrets. */
export function clearRegisteredSecrets(): void {
  extraSecrets.clear();
}

export function redact(input: unknown): string {
  let text = typeof input === "string" ? input : safeString(input);
  for (const secret of extraSecrets) {
    if (secret && text.includes(secret)) text = text.split(secret).join("[redacted]");
  }
  return text.replace(PREFIXED_SECRET, "$1_[redacted]");
}

/**
 * Redacts a claim URL's secret fragment. Used only for log lines: the human-facing
 * init output prints the claim URL in full on purpose, because the person needs it.
 */
export function redactClaimUrl(input: string): string {
  return redact(input).replace(CLAIM_FRAGMENT, "$1[redacted]");
}

function safeString(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  } catch {
    return String(value);
  }
}
