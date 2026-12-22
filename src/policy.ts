// One authorization policy for every path into Kijito memory: the auto-recall and
// capture hooks, the provider-neutral memory runtime, and all seven agent tools.
//
// Kijito memory belongs to the agent's owner. Who is asking is read only from
// TRUSTED HOST CONTEXT that OpenClaw stamps on the call (never from tool
// arguments, which the model writes):
//
//   memoryAudience   host-resolved partition for this turn. `owner-private` means a
//                    direct turn from the agent's trusted owner; `conversation` means a
//                    group/channel/thread turn or a direct turn from someone else.
//                    Absent means the host could not resolve it (unknown).
//   senderIsOwner    trusted owner bit (tool context only; hooks do not carry it).
//
// Rules (default deny):
//   read    owner-private → allow. conversation → only if the operator set
//           recallInSharedConversations. unknown → only if the operator set
//           allowUnknownAudience. An explicit senderIsOwner=false never reads private
//           memory unless the operator opted into shared reads.
//   write   (remember, correct, fade, update, store, auto-capture) owner only: owner-private
//           audience, or unknown audience with a trusted senderIsOwner=true. Never in a
//           shared conversation. The operator can allow unknown-audience writes with
//           allowUnknownAudience.
//
// Checks run at execution time, on every call, and the audience is re-asserted
// current right before and after remote I/O when the host supplies the check.

import type { KijitoPluginConfig } from "./config.js";

export type Access = "read" | "write";

export interface TrustedCallerContext {
  agentId?: string;
  memoryAudience?: { kind: string; agentId?: string };
  senderIsOwner?: boolean;
  assertMemoryAudienceCurrent?: () => void;
  /** The host's live check that this tool call and the plugin are still current (tool calls only). */
  assertInvocationCurrent?: () => void;
}

export type PolicyConfig = Pick<KijitoPluginConfig, "recallInSharedConversations" | "allowUnknownAudience">;

export type Decision = { allowed: true } | { allowed: false; reason: DenyReason; message: string };

export type DenyReason =
  | "shared_conversation"
  | "not_owner"
  | "unknown_audience"
  | "audience_mismatch"
  | "stale_audience"
  | "stale_invocation";

const CONFIG_PREFIX = "plugins.entries.kijito.config";

export function decide(access: Access, ctx: TrustedCallerContext, cfg: PolicyConfig, what = "Kijito memory"): Decision {
  const audience = ctx.memoryAudience;

  if (audience?.agentId && ctx.agentId && audience.agentId !== ctx.agentId) {
    return deny("audience_mismatch", `${what} is not available: the host's memory audience belongs to a different agent.`);
  }
  try {
    ctx.assertMemoryAudienceCurrent?.();
  } catch {
    return deny("stale_audience", `${what} is not available: this conversation's session changed while the request was running.`);
  }
  try {
    ctx.assertInvocationCurrent?.();
  } catch {
    return deny("stale_invocation", `${what} is not available: this tool call is no longer current (its turn ended or the plugin was reloaded).`);
  }

  if (access === "read") {
    if (audience?.kind === "owner-private") {
      if (ctx.senderIsOwner === false && !cfg.recallInSharedConversations) {
        return deny("not_owner", notOwnerReadMessage(what));
      }
      return { allowed: true };
    }
    if (audience?.kind === "conversation") {
      return cfg.recallInSharedConversations ? { allowed: true } : deny("shared_conversation", sharedReadMessage(what));
    }
    // Missing or unrecognized audience: the host could not say who can see this turn.
    return cfg.allowUnknownAudience ? { allowed: true } : deny("unknown_audience", unknownMessage(what));
  }

  // write
  if (audience?.kind === "owner-private") {
    return ctx.senderIsOwner === false ? deny("not_owner", writeMessage(what)) : { allowed: true };
  }
  if (audience?.kind === "conversation") {
    return deny("shared_conversation", writeMessage(what));
  }
  if (ctx.senderIsOwner === true || cfg.allowUnknownAudience) return { allowed: true };
  return deny("unknown_audience", unknownMessage(what));
}

/** Re-checks a previously allowed decision (after awaited I/O). Throws PolicyDenied. */
export function recheck(access: Access, ctx: TrustedCallerContext, cfg: PolicyConfig, what?: string): void {
  const d = decide(access, ctx, cfg, what);
  if (!d.allowed) throw new PolicyDenied(d.reason, d.message);
}

export class PolicyDenied extends Error {
  readonly reason: DenyReason;
  constructor(reason: DenyReason, message: string) {
    super(message);
    this.name = "PolicyDenied";
    this.reason = reason;
  }
}

function deny(reason: DenyReason, message: string): Decision {
  return { allowed: false, reason, message };
}

function sharedReadMessage(what: string): string {
  return (
    `${what} is private to this agent's owner and is not read in shared conversations ` +
    `(group chats, or messages from someone other than the owner). The owner can allow it with ${CONFIG_PREFIX}.recallInSharedConversations.`
  );
}

function notOwnerReadMessage(what: string): string {
  return `${what} is private to this agent's owner, and this request did not come from the owner.`;
}

function writeMessage(what: string): string {
  return `Only this agent's owner can change ${what}, in a private conversation with the agent; this request did not come from the owner there.`;
}

function unknownMessage(what: string): string {
  return (
    `${what} is not available here: OpenClaw could not confirm that this conversation is private to the agent's owner. ` +
    `The owner can allow it with ${CONFIG_PREFIX}.allowUnknownAudience.`
  );
}

/** Maps the memory runtime's caller authority onto the same policy. */
export function decideForAuthority(
  access: Access,
  authority:
    | { kind: "operator"; scopes: readonly string[] }
    | { kind: "session"; audience?: { kind: string; agentId?: string } }
    | { kind: "host"; operation: string }
    | { kind: string; [k: string]: unknown },
  agentId: string,
  assertCurrent: () => void,
  cfg: PolicyConfig,
): Decision {
  if (authority.kind === "operator") {
    // An authenticated Gateway operator (the owner's own CLI or Control UI).
    const scopes = (authority as { scopes?: readonly string[] }).scopes ?? [];
    const ok =
      access === "read"
        ? scopes.some((s) => s === "operator.read" || s === "operator.write" || s === "operator.admin")
        : scopes.some((s) => s === "operator.write" || s === "operator.admin");
    return ok ? { allowed: true } : deny("not_owner", `The operator connection lacks the scope to ${access} Kijito memory.`);
  }
  if (authority.kind === "session") {
    return decide(access, {
      agentId,
      memoryAudience: (authority as { audience?: { kind: string; agentId?: string } }).audience,
      assertMemoryAudienceCurrent: assertCurrent,
    }, cfg);
  }
  // Host authority names an internal operation; it grants neither private nor conversation access.
  return decide(access, { agentId, assertMemoryAudienceCurrent: assertCurrent }, cfg);
}
