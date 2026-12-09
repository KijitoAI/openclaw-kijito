// OpenClaw's provider-neutral memory runtime, served by Kijito.
//
// This lets host consumers (the Gateway's memory.search/get/status, doctor and
// CLI status, Memory Wiki, voice fast context) read Kijito through the memory
// slot. Mutations stay with the plugin's own tools.

import { KijitoClient, KijitoError, firstMemoryId } from "./client.js";
import type { KijitoPluginConfig } from "./config.js";
import { isValidId, neutralize, untrustedToolText } from "./format.js";
import { PolicyDenied, decideForAuthority, type Access } from "./policy.js";

export const PROVIDER_ID = "kijito";

type Authority =
  | { kind: "operator"; scopes: readonly string[] }
  | { kind: "session"; sessionKey: string; sandboxed: boolean; audience?: { kind: string } }
  | { kind: "host"; operation: string };

interface OpenParams {
  agentId: string;
  purpose?: "default" | "status" | "cli";
  context: { authority: Authority; assertCurrent(): void; signal?: AbortSignal };
}

export interface MemoryRuntimeDeps {
  cfg: KijitoPluginConfig;
  client: () => Promise<KijitoClient | undefined>;
  persona: (agentId?: string) => string;
}

export function createProviderRuntime(deps: MemoryRuntimeDeps) {
  return {
    async open(params: OpenParams) {
      const client = await deps.client();
      if (!client) {
        return { provider: null, error: "Kijito has no API key configured; run `openclaw kijito init`." };
      }
      const persona = deps.persona(params.agentId);
      const { context } = params;
      const canStore = params.purpose !== "status";
      // One policy for every path (see policy.ts), decided from the host's caller authority.
      const guard = (access: Access) => {
        context.assertCurrent();
        const d = decideForAuthority(access, context.authority, params.agentId, () => context.assertCurrent(), deps.cfg);
        if (!d.allowed) throw new PolicyDenied(d.reason, d.message);
      };
      const timeoutMs = Math.max(deps.cfg.recallTimeoutMs, 5000);

      const provider = {
        capabilities: {
          sources: ["memory"] as const,
          pagination: false,
          candidates: [] as const,
          projectFilter: false,
          store: canStore,
        },
        async search(request: { query: string; maxResults?: number; minScore?: number }) {
          guard("read");
          const items = await client.recall(
            { query: request.query, persona, limit: Math.min(Math.max(request.maxResults ?? 5, 1), 20) },
            { timeoutMs, signal: context.signal },
          );
          guard("read");
          const minScore = request.minScore ?? 0;
          return {
            hits: items
              .filter((i) => isValidId(i.id))
              .filter((i) => typeof i.score !== "number" || i.score >= minScore)
              .map((i) => ({
                reference: { providerId: PROVIDER_ID, id: String(i.id) },
                excerpt: neutralize(String(i.content ?? "")),
                ...(typeof i.score === "number" ? { score: i.score } : {}),
                source: "memory",
                citations: [{ label: `kijito:${i.id}`, reference: { providerId: PROVIDER_ID, id: String(i.id) } }],
              })),
            coverage: "partial" as const,
          };
        },
        async get(request: { reference: { providerId: string; id: string } }) {
          guard("read");
          if (request.reference.providerId !== PROVIDER_ID || !/^\d{1,19}$/.test(request.reference.id)) {
            return { status: "not_found" as const };
          }
          try {
            const text = await client.get(request.reference.id, persona, { timeoutMs, signal: context.signal });
            guard("read");
            return {
              status: "ok" as const,
              reference: { providerId: PROVIDER_ID, id: request.reference.id },
              text: untrustedToolText(`memory ${request.reference.id}`, text),
            };
          } catch (err) {
            if (err instanceof KijitoError && err.status === 404) return { status: "not_found" as const };
            throw err;
          }
        },
        async health() {
          context.assertCurrent();
          try {
            await client.verifyKey({ timeoutMs: 5000, signal: context.signal });
            return { status: "ready" as const, details: { baseUrl: client.baseUrl, persona } };
          } catch (err) {
            if (err instanceof KijitoError && (err.status === 401 || err.status === 403)) {
              return { status: "unavailable" as const, message: "Kijito refused the API key." };
            }
            return {
              status: "degraded" as const,
              message: err instanceof Error ? err.message : "Kijito could not be reached.",
            };
          }
        },
        async close() {},
        ...(canStore
          ? {
              async store(request: { text: string; title?: string; tags?: readonly string[] }) {
                guard("write");
                const content = request.title ? `${request.title}: ${request.text}` : request.text;
                const result = await client.remember(
                  { content, persona, tags: request.tags ? [...request.tags] : undefined },
                  { timeoutMs, signal: context.signal },
                );
                const id = firstMemoryId(result);
                if (!id) return { status: "rejected" as const, reason: result.slice(0, 200) };
                return { status: "stored" as const, reference: { providerId: PROVIDER_ID, id } };
              },
            }
          : {}),
      };
      return { provider };
    },
  };
}
