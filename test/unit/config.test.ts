import { describe, expect, it } from "vitest";
import { parseConfig, resolvePersona, sanitizePersona } from "../../src/config.js";
import { redact, redactClaimUrl } from "../../src/redact.js";
import { TEST_CLAIM_SECRET, TEST_KEY } from "./helpers.js";

describe("config", () => {
  it("defaults", () => {
    const c = parseConfig(undefined, {});
    expect(c).toMatchObject({
      apiKeySource: "none",
      baseUrl: "https://api.kijito.ai",
      autoRecall: true,
      topK: 5,
      autoCapture: false,
      recallTimeoutMs: 2500,
      recallInSharedConversations: false,
    });
    expect(c.apiKey).toBeUndefined();
  });
  it("an unresolved ${KIJITO_API_KEY} placeholder falls back to the environment", () => {
    expect(parseConfig({ apiKey: "${KIJITO_API_KEY}" }, {}).apiKeySource).toBe("none");
    expect(parseConfig({ apiKey: "${KIJITO_API_KEY}" }, { KIJITO_API_KEY: TEST_KEY })).toMatchObject({ apiKey: TEST_KEY, apiKeySource: "env" });
    expect(parseConfig({ apiKey: TEST_KEY }, { KIJITO_API_KEY: "other" })).toMatchObject({ apiKey: TEST_KEY, apiKeySource: "config" });
    expect(parseConfig({ apiKey: { source: "file", provider: "kijito-key", id: "value" } }, {}).apiKeySource).toBe("unresolved-ref");
  });
  it("clamps numbers", () => {
    expect(parseConfig({ topK: 99, recallTimeoutMs: 1 }, {})).toMatchObject({ topK: 20, recallTimeoutMs: 250 });
  });
});

describe("persona", () => {
  it("sanitizes names", () => {
    expect(sanitizePersona("Clawdia the Bot!")).toBe("clawdia-the-bot");
    expect(sanitizePersona("***")).toBe("openclaw-agent");
    expect(sanitizePersona("x".repeat(100))).toHaveLength(64);
  });
  it("prefers config, then the agent's display name, then a non-generic id", () => {
    const host = { agents: { entries: { scout: { identity: { name: "Scout" } }, main: {} } } };
    expect(resolvePersona(parseConfig({ persona: "Fixed" }, {}), host, "scout")).toBe("fixed");
    expect(resolvePersona(parseConfig({}, {}), host, "scout")).toBe("scout");
    expect(resolvePersona(parseConfig({}, {}), host, "main")).toBe("openclaw-agent");
    expect(resolvePersona(parseConfig({}, {}), host, "helper")).toBe("helper");
  });
});

describe("redaction", () => {
  it("removes keys and claim secrets", () => {
    const s = redact(`key=${TEST_KEY} claim=${TEST_CLAIM_SECRET}`);
    expect(s).not.toContain(TEST_KEY);
    expect(s).not.toContain(TEST_CLAIM_SECRET);
    expect(redactClaimUrl("https://kijito.ai/claim#abcdef")).toBe("https://kijito.ai/claim#[redacted]");
  });
});
