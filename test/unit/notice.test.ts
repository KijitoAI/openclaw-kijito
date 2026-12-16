// The no-key notice goes through OpenClaw's session-notice API (api.runtime.system): every client shows
// it, the model never sees it. These tests pin the call the plugin makes and its fallbacks.

import { describe, expect, it } from "vitest";
import { NO_KEY_NOTICE } from "../../src/hooks.js";
import { postNoKeyNotice } from "../../src/index.js";

const CTX = { agentId: "main", sessionKey: "agent:main:main", sessionId: "sess-1" };
const GENERATION = { agentId: "main", storePath: "/x", sessionKey: "agent:main:main", sessionId: "sess-1", lifecycleRevision: null };

function fakeApi(system: Record<string, unknown> | undefined) {
  const warnings: string[] = [];
  const api = { runtime: system === undefined ? {} : { system }, logger: { warn: (l: string) => warnings.push(l) } };
  return { api: api as any, warnings };
}

describe("postNoKeyNotice", () => {
  it("posts the notice to the turn's session generation, once per session id, and delivers to a channel", async () => {
    const calls: any[] = [];
    const { api } = fakeApi({
      captureSessionGeneration: async (p: unknown) => {
        calls.push(["capture", p]);
        return GENERATION;
      },
      postSessionNotice: async (p: unknown) => {
        calls.push(["post", p]);
        return { status: "posted", delivered: false };
      },
    });
    expect(await postNoKeyNotice(api, CTX)).toBe("posted");
    expect(calls).toEqual([
      ["capture", { agentId: "main", sessionKey: "agent:main:main" }],
      [
        "post",
        {
          generation: GENERATION,
          notice: { type: "no-key", text: NO_KEY_NOTICE, data: {} },
          idempotencyKey: "kijito-no-key:sess-1",
          deliver: {},
        },
      ],
    ]);
  });

  it("without delivery (session start), posts to the transcript only", async () => {
    const posts: any[] = [];
    const { api } = fakeApi({
      captureSessionGeneration: async () => GENERATION,
      postSessionNotice: async (p: unknown) => {
        posts.push(p);
        return { status: "posted", delivered: false };
      },
    });
    expect(await postNoKeyNotice(api, CTX, { deliver: false })).toBe("posted");
    expect(posts[0]).toEqual({ generation: GENERATION, notice: { type: "no-key", text: NO_KEY_NOTICE, data: {} }, idempotencyKey: "kijito-no-key:sess-1" });
  });

  it("reports a session that changed as skipped and a failed post as failed (with a log line)", async () => {
    const skipped = fakeApi({ captureSessionGeneration: async () => GENERATION, postSessionNotice: async () => ({ status: "skipped", reason: "session-changed" }) });
    expect(await postNoKeyNotice(skipped.api, CTX)).toBe("skipped");
    const failed = fakeApi({ captureSessionGeneration: async () => GENERATION, postSessionNotice: async () => ({ status: "failed", stage: "transcript", error: "locked" }) });
    expect(await postNoKeyNotice(failed.api, CTX)).toBe("failed");
    expect(failed.warnings.join("\n")).toMatch(/could not show the "memory is off" notice \(transcript\)$/);
  });

  it("is unsupported without the API, without a session, or without an agent id", async () => {
    expect(await postNoKeyNotice(fakeApi(undefined).api, CTX)).toBe("unsupported");
    expect(await postNoKeyNotice(fakeApi({ captureSessionGeneration: async () => GENERATION }).api, CTX)).toBe("unsupported");
    const live = fakeApi({ captureSessionGeneration: async () => undefined, postSessionNotice: async () => ({ status: "posted", delivered: false }) });
    expect(await postNoKeyNotice(live.api, CTX)).toBe("unsupported");
    const ok = fakeApi({ captureSessionGeneration: async () => GENERATION, postSessionNotice: async () => ({ status: "posted", delivered: false }) });
    expect(await postNoKeyNotice(ok.api, { sessionKey: "agent:main:main" })).toBe("unsupported");
    expect(await postNoKeyNotice(ok.api, { agentId: "main" })).toBe("unsupported");
  });
});
