#!/usr/bin/env node
// ONE live round trip against production Kijito, through the plugin's own code
// (built dist/): sign up a throwaway agent, remember → recall → correct → recall,
// fade, update (current-state note: new, edited, another id refused), the auto catch-up of a new
// session (opens with the note's id), auto-recall injection, then delete the account with its claim
// secret and confirm the key is refused.
//
// Prints statuses only. The key and claim secret are written to 0600 files in a
// scratch directory and never printed; the files are deleted at the end.
//
// Creates exactly one production account per run. Run it deliberately.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { KijitoClient, KijitoError, USER_AGENT } = await import(path.join(repo, "dist/client.js"));
const { createTools } = await import(path.join(repo, "dist/tools.js"));
const { createHooks } = await import(path.join(repo, "dist/hooks.js"));
const { parseConfig } = await import(path.join(repo, "dist/config.js"));
const { redact, registerSecret } = await import(path.join(repo, "dist/redact.js"));

const BASE = process.env.KIJITO_LIVE_BASE_URL ?? "https://api.kijito.ai";
const date = new Date().toISOString().slice(0, 10);
const AGENT = `openclaw-plugin-test-${date}`;
const PERSONA = "openclaw-plugin-test";

const scratch = fs.mkdtempSync(path.join(repo, ".openclaw-test", "live-"));
fs.chmodSync(scratch, 0o700);
const keyFile = path.join(scratch, "key");
const claimFile = path.join(scratch, "claim");

const results = [];
const say = (line) => console.log(redact(line));
function check(name, ok, detail = "") {
  results.push({ name, ok });
  say(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  [${detail}]` : ""}`);
}
const textOf = (r) => r.content.map((c) => c.text).join("\n");

let apiKey;
let claimSecret;
let deleted = false;
let declineStatus = "not sent";
async function decline() {
  const resp = await fetch(`${BASE}/api/account-claim/decline`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
    body: JSON.stringify({ secret: fs.readFileSync(claimFile, "utf8") }),
  });
  declineStatus = String(resp.status);
  const body = await resp.json().catch(() => ({}));
  return resp.status === 200 && body.deleted === true;
}
try {
  // ---- sign up -------------------------------------------------------------
  const anon = new KijitoClient({ baseUrl: BASE, timeoutMs: 30_000 });
  let signup;
  try {
    signup = await anon.signup(AGENT, "openclaw-test");
  } catch (err) {
    check("agent-signup", false, err instanceof KijitoError ? `status ${err.status} ${err.code ?? ""}` : "network");
    throw new Error("stop");
  }
  apiKey = signup.api_key;
  claimSecret = signup.claim_url.split("#")[1];
  registerSecret(apiKey);
  registerSecret(claimSecret);
  fs.writeFileSync(keyFile, apiKey, { mode: 0o600 });
  fs.writeFileSync(claimFile, claimSecret, { mode: 0o600 });
  check("agent-signup → 201 with key + claim URL", apiKey.startsWith("kjt_") && /^https:\/\/kijito\.ai\/claim#/.test(signup.claim_url), `claim secret prefix ${claimSecret.slice(0, 4)}`);

  const client = new KijitoClient({ baseUrl: BASE, apiKey, timeoutMs: 30_000 });
  await client.verifyKey();
  check("GET /api/auth/me with the new key → 200", true);

  // ---- tools, exactly as the agent calls them --------------------------------
  const logs = [];
  const tools = Object.fromEntries(
    createTools({
      client: async () => client,
      persona: () => PERSONA,
      log: (l) => logs.push(l),
      // The owner's private chat, as the host resolves it (the 0.1.2 owner-only policy needs this).
      caller: { agentId: "main", memoryAudience: { kind: "owner-private", agentId: "main" }, senderIsOwner: true },
      policy: { recallInSharedConversations: false, allowUnknownAudience: false },
    }).map((t) => [t.name, t]),
  );

  const t0 = Date.now();
  const startup = await tools.kijito_startup.execute("s", {});
  check("kijito_startup (MCP tools/call) → text", startup.details.ok === true && textOf(startup).length > 0, `${textOf(startup).length} chars, ${Date.now() - t0} ms`);

  const rem = await tools.kijito_remember.execute("r", {
    content: "OpenClaw plugin live test: the release codename for the test build is BLUE HERON.",
    importance: 0.5,
  });
  const origId = rem.details.id;
  say(`      remember reply: ${textOf(rem).slice(0, 160).replace(/\n/g, " | ")}`);
  check("kijito_remember → id", rem.details.ok === true && /^\d+$/.test(origId ?? ""), `id ${origId}`);

  let t1 = Date.now();
  const rec1 = await tools.kijito_recall.execute("q1", { query: "what is the release codename for the test build", limit: 5 });
  const recall1Ms = Date.now() - t1;
  check("kijito_recall finds it", rec1.details.ok === true && rec1.details.ids.includes(origId), `${rec1.details.count} results, ${recall1Ms} ms, top id ${rec1.details.ids[0]}`);

  const cor = await tools.kijito_correct.execute("c", {
    id: origId,
    content: "OpenClaw plugin live test: the release codename for the test build is GREEN FALCON, not BLUE HERON.",
  });
  const newId = cor.details.id;
  say(`      correct reply: ${textOf(cor).slice(0, 200).replace(/\n/g, " | ")}`);
  check("kijito_correct → new id", cor.details.ok === true && /^\d+$/.test(newId ?? "") && newId !== origId, `new id ${newId}`);

  t1 = Date.now();
  const rec2 = await tools.kijito_recall.execute("q2", { query: "what is the release codename for the test build", limit: 5 });
  const recall2Ms = Date.now() - t1;
  check(
    "recall after correct returns the correction, not the retired memory",
    rec2.details.ids[0] === newId && !rec2.details.ids.includes(origId) && textOf(rec2).includes("GREEN FALCON"),
    `ids ${rec2.details.ids.join(",")}, ${recall2Ms} ms`,
  );

  const got = await tools.kijito_get.execute("g", { id: origId });
  check("kijito_get on the retired memory shows it retired", got.details.ok === true && /retired|believed-false|corrected/i.test(textOf(got)));

  // ---- auto-recall hook against live Kijito ---------------------------------
  const cfg = parseConfig({ apiKey, baseUrl: BASE, startupOnSessionStart: true }, {});
  const hookLogs = [];
  const hooks = createHooks({ cfg, client: async () => client, persona: () => PERSONA, log: (l) => hookLogs.push(l) });
  const OWNER = { agentId: "main", memoryAudience: { kind: "owner-private", agentId: "main" } };
  // The catch-up runs inside the first beforePromptBuild of a session (there is no separate session_start hook).
  t1 = Date.now();
  const inj = await hooks.beforePromptBuild({ prompt: "Remind me of the test build's release codename?" }, { ...OWNER, sessionKey: "live" });
  const hookMs = Date.now() - t1;
  const block = inj?.prependContext ?? "";
  check(
    "auto-recall injects the correction with its id (within the 2.5 s budget)",
    block.includes(`[memory ${newId}]`) && block.includes("GREEN FALCON") && !block.includes(`[memory ${origId}]`) && block.length <= cfg.maxInjectChars + cfg.startupMaxChars + 2,
    `${hookMs} ms, block ${block.length} chars, catch-up ${block.includes("<kijito-catch-up>") ? "present" : "absent"}, log lines ${hookLogs.length}`,
  );

  // ---- fade ---------------------------------------------------------------------
  const rem2 = await tools.kijito_remember.execute("r2", { content: "OpenClaw plugin live test: a temporary note about a parking spot on level 3." });
  const fadeId = rem2.details.id;
  const fd = await tools.kijito_fade.execute("f", { id: fadeId });
  const rec3 = await tools.kijito_recall.execute("q3", { query: "temporary note about a parking spot", limit: 5 });
  check("kijito_fade removes a memory from recall", fd.details.ok === true && !rec3.details.ids.includes(fadeId), `faded ${fadeId}`);

  // ---- kijito_update: a current-state note, designated, then edited in place; nothing else --------
  const up1 = await tools.kijito_update.execute("u1", { content: "CURRENT STATE: OpenClaw plugin live test, first note. Next: decline this account." });
  const noteId = up1.details.id;
  check("kijito_update with no note yet → new note, designated", up1.details.ok === true && /^\d+$/.test(noteId ?? "") && up1.details.created === true && up1.details.designated === true, `id ${noteId}`);
  const up2 = await tools.kijito_update.execute("u2", { id: noteId, content: "CURRENT STATE: OpenClaw plugin live test, note edited in place. Next: decline this account." });
  check("kijito_update with the note's id → edited in place (PATCH)", up2.details.ok === true && up2.details.id === noteId && up2.details.created === false);
  const up3 = await tools.kijito_update.execute("u3", { id: newId, content: "CURRENT STATE: this must not land." });
  check(
    "kijito_update with another memory's id → refused before any write",
    up3.details.ok === false && up3.details.reason === "not_current_state_note" && textOf(up3).includes(`current-state note [${noteId}]`),
  );
  const up4 = await tools.kijito_update.execute("u4", { content: "CURRENT STATE: OpenClaw plugin live test, edited again without the id. Next: decline this account." });
  check("kijito_update without an id → the same note edited in place", up4.details.ok === true && up4.details.id === noteId && up4.details.created === false);
  const st2 = await tools.kijito_startup.execute("s2", {});
  check("kijito_startup shows the edited current-state note", textOf(st2).includes("edited again without the id") && textOf(st2).includes(`[${noteId}]`), `${textOf(st2).length} chars`);
  const got2 = await tools.kijito_get.execute("g2", { id: newId });
  check("the memory kijito_update refused is unchanged", got2.details.ok === true && !textOf(got2).includes("this must not land"));

  // ---- the automatic catch-up of a new session opens with the note (default budget) ---------------
  // A longer wait than the 2.5 s default, so a slow catch-up on prod does not hide what this checks: its shape.
  const cfg2 = parseConfig({ apiKey, baseUrl: BASE, startupOnSessionStart: true, recallTimeoutMs: 8000 }, {});
  const hooks2 = createHooks({ cfg: cfg2, client: async () => client, persona: () => PERSONA, log: () => {} });
  const inj2 = await hooks2.beforePromptBuild({ prompt: "Where were we?" }, { ...OWNER, sessionKey: "live-2", sessionId: "live-2" });
  const catchUp = (inj2?.prependContext ?? "").split("</kijito-catch-up>")[0];
  // The same at the DEFAULT settings (2.5 s deadline): a late catch-up must reach the model on the next turn.
  const cfg3 = parseConfig({ apiKey, baseUrl: BASE, startupOnSessionStart: true }, {});
  const hooks3 = createHooks({ cfg: cfg3, client: async () => client, persona: () => PERSONA, log: () => {} });
  const live3 = { ...OWNER, sessionKey: "live-3", sessionId: "live-3" };
  const t3 = Date.now();
  let inj3 = await hooks3.beforePromptBuild({ prompt: "Where were we?" }, live3);
  const firstTurnMs = Date.now() - t3;
  let lateTurn = false;
  if (!(inj3?.prependContext ?? "").includes("<kijito-catch-up>")) {
    lateTurn = true;
    await new Promise((r) => setTimeout(r, 9000)); // the catch-up's own 8 s limit, plus margin
    inj3 = await hooks3.beforePromptBuild({ prompt: "And now?" }, live3);
  }
  const catchUp3 = (inj3?.prependContext ?? "").split("</kijito-catch-up>")[0];
  check(
    "at the default 2.5 s deadline the note reaches the model by the session's second turn at the latest",
    catchUp3.split("\n")[2] === `Current-state note: [${noteId}]` && catchUp3.includes("edited again without the id"),
    `${lateTurn ? "shown on the second turn" : "shown on the first turn"}, first turn ${firstTurnMs} ms`,
  );
  check(
    "a new session's auto catch-up opens with 'Current-state note: [id]' and the note text, within startupMaxChars",
    catchUp.split("\n")[2] === `Current-state note: [${noteId}]` && catchUp.includes("edited again without the id") && catchUp.length + 18 <= cfg2.startupMaxChars,
    `${catchUp.length + 18} chars`,
  );

  // The deliberate refusal above (u3) logs exactly one line; anything else is a real failure.
  const expectedLog = "kijito: kijito_update refused (not_current_state_note)";
  const unexpected = logs.filter((l) => l !== expectedLog);
  check(
    "no tool logged a failure (only the deliberate kijito_update refusal, once)",
    unexpected.length === 0 && logs.length === 1,
    `${logs.length} lines${unexpected.length ? `; unexpected: ${unexpected.map(redact).join(" | ")}` : ""}`,
  );

  // ---- delete the account with its claim secret ------------------------------
  deleted = await decline();
  check("POST /api/account-claim/decline → deleted", deleted, `status ${declineStatus}`);

  let after = "unknown";
  try {
    await new KijitoClient({ baseUrl: BASE, apiKey: fs.readFileSync(keyFile, "utf8"), timeoutMs: 20_000 }).verifyKey();
    after = "200";
  } catch (err) {
    after = err instanceof KijitoError && err.status ? String(err.status) : "network";
  }
  check("the key now answers 401", after === "401", `status ${after}`);
} catch (err) {
  if (!(err instanceof Error && err.message === "stop")) {
    check("live round trip ran to completion", false, redact(err instanceof Error ? err.message : String(err)));
  }
} finally {
  if (claimSecret && !deleted) {
    try {
      deleted = await decline();
      say(`cleanup decline: status ${declineStatus}`);
    } catch {}
  }
  if (apiKey && !deleted) say("WARNING: the test account was NOT deleted; its claim secret is in the scratch claim file — decline it by hand.");
  if (deleted || !apiKey) fs.rmSync(scratch, { recursive: true, force: true });
  say(`scratch files ${fs.existsSync(scratch) ? "KEPT (account not deleted)" : "deleted"}`);
}

const passed = results.filter((r) => r.ok).length;
console.log(`\nLIVE: ${passed} passed, ${results.length - passed} failed`);
process.exit(results.length - passed ? 1 : 0);
