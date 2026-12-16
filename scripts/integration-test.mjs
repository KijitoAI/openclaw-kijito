#!/usr/bin/env node
// Real-OpenClaw integration test. Installs the packed plugin into an isolated
// OpenClaw home (nothing touches ~/.openclaw), runs `openclaw kijito init` against
// a local fake Kijito, then runs real agent turns against a scripted local model (including a
// turn with no key configured, and a kijito_update turn).
//
// Requires: `npm run build` first, and OpenClaw installed at
// .openclaw-test/oc/node_modules/openclaw (see README "Development").

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeKijito, startFakeModel } from "./fakes.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratch = path.join(repo, ".openclaw-test");
const ocBin = process.env.OPENCLAW_BIN ?? path.join(scratch, "oc/node_modules/.bin/openclaw");
if (!fs.existsSync(ocBin)) {
  console.error(`OpenClaw not found at ${ocBin}. Install it: (cd .openclaw-test/oc && npm i openclaw@2026.12.6)`);
  process.exit(2);
}

const FAKE_KEY = "kjt_FAKEKEY_integration_" + Math.random().toString(36).slice(2, 14);
const FAKE_CLAIM = "https://kijito.ai/claim#kjc_FAKECLAIM_" + Math.random().toString(36).slice(2, 14);

const runDir = path.join(scratch, `run-${Date.now()}`);
const home = path.join(runDir, "home");
const stateDir = path.join(home, ".openclaw");
const configPath = path.join(stateDir, "openclaw.json");
const workDir = path.join(runDir, "work");
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

const env = {
  ...process.env,
  HOME: home,
  OPENCLAW_HOME: home,
  OPENCLAW_STATE_DIR: stateDir,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_NO_AUTO_UPDATE: "1",
  NO_COLOR: "1",
};
delete env.KIJITO_API_KEY;

const results = [];
const transcript = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail && !ok ? `\n      ${detail}` : ""}`);
}

function oc(args, { cwd = workDir } = {}) {
  // Async spawn: the fake servers live in this process and must keep serving.
  return new Promise((resolve) => {
    const child = spawn(ocBin, args, { cwd, env });
    let stdout = "";
    let rawErr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (rawErr += d));
    const timer = setTimeout(() => child.kill("SIGTERM"), 240_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      const stderr = rawErr
        .split("\n")
        .filter((l) => !l.includes("SECURITY WARNING") && l.trim())
        .join("\n");
      transcript.push({ args, status, stdout, stderr });
      resolve({ status, stdout, stderr });
    });
  });
}

function lastJson(text) {
  const line = text.trim().split("\n").filter((l) => l.trim().startsWith("{")).pop();
  try {
    return JSON.parse(line ?? "{}");
  } catch {
    return {};
  }
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

async function waitForPort(port, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const up = await new Promise((r) => {
      const s = net.connect(port, "127.0.0.1", () => {
        s.end();
        r(true);
      });
      s.on("error", () => r(false));
    });
    if (up) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function fakeModels(baseUrl) {
  return {
    providers: {
      fake: {
        baseUrl,
        api: "openai-completions",
        apiKey: "not-a-real-key",
        models: [{ id: "fake-model", name: "Fake", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      },
    },
  };
}

function readConfig() {
  return JSON.parse(fs.readFileSync(configPath, "utf8"));
}
function writeConfig(cfg) {
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
}

// ---- 0. pack ---------------------------------------------------------------
const pack = spawnSync("npm", ["pack", "--pack-destination", runDir, "--silent"], { cwd: repo, encoding: "utf8" });
const tgz = path.join(runDir, pack.stdout.trim().split("\n").pop());
check("npm pack produced a tarball", pack.status === 0 && fs.existsSync(tgz), pack.stderr);

const kijito = await startFakeKijito({ key: FAKE_KEY, claimUrl: FAKE_CLAIM });
let gateway;
let gatewayLog = "";
const model = await startFakeModel({ toolName: "kijito_recall", toolArgs: { query: "deploy" }, finalText: "Done: found the deploy note." });

try {
  // ---- 1. install ----------------------------------------------------------
  const install = await oc(["plugins", "install", `npm-pack:${tgz}`, "--force", "--accept-capabilities"]);
  check("plugins install npm-pack succeeds", install.status === 0 && /Installed plugin: kijito/.test(install.stdout + install.stderr), install.stdout + install.stderr);
  check("install selects the memory slot", readConfig().plugins?.slots?.memory === "kijito");

  // ---- 2. status before init ----------------------------------------------
  const pre = await oc(["kijito", "status", "--json"]);
  const preJson = lastJson(pre.stdout);
  check("status before init: no key, exit 1", pre.status === 1 && preJson.key === "missing", pre.stdout + pre.stderr);

  // ---- 2b. no key: the person sees that memory is off, once per session; the model never sees it ----
  // Turns go through a foreground Gateway on loopback (the path the TUI, Control UI and channels use).
  const gwPort = await freePort();
  const nk = readConfig();
  nk.models = fakeModels(model.url);
  nk.agents = { ...(nk.agents ?? {}), defaults: { ...(nk.agents?.defaults ?? {}), model: { primary: "fake/fake-model" } } };
  nk.tools = { ...(nk.tools ?? {}), toolSearch: false };
  nk.gateway = { mode: "local", port: gwPort, bind: "loopback", auth: { mode: "none" } };
  writeConfig(nk);
  const beforeNk = { model: model.requests.length, kijito: kijito.calls.length };
  gateway = spawn(ocBin, ["gateway", "--port", String(gwPort), "--bind", "loopback", "--auth", "none", "--allow-unconfigured"], { cwd: workDir, env });
  gateway.stdout.on("data", (d) => (gatewayLog += d));
  gateway.stderr.on("data", (d) => (gatewayLog += d));
  const gwUp = await waitForPort(gwPort, 60_000);
  check("no key: a local Gateway started", gwUp, gatewayLog.slice(-500));
  const nk1 = await oc(["agent", "--session-key", "agent:main:no-key", "--message", "Hello?", "--json"]);
  const nk2 = await oc(["agent", "--session-key", "agent:main:no-key", "--message", "Hello again?", "--json"]);
  gateway.kill("SIGTERM");
  gateway = undefined;
  check("no key: two turns in one Gateway session complete", nk1.status === 0 && nk2.status === 0, (nk1.stderr + nk2.stderr).slice(0, 500));
  const exp = await oc(["sessions", "export-trajectory", "--session-key", "agent:main:no-key", "--output", "no-key", "--workspace", workDir, "--json"]);
  let noticeRows = [];
  try {
    const branch = JSON.parse(fs.readFileSync(path.join(workDir, ".openclaw", "trajectory-exports", "no-key", "session-branch.json"), "utf8"));
    noticeRows = (branch.entries ?? []).filter((e) => JSON.stringify(e.message?.content ?? "").includes("Kijito memory is off"));
  } catch {}
  check(
    "no key: the session shows 'Kijito memory is off: run `openclaw kijito init`' once (a session notice, not a model reply)",
    noticeRows.length === 1 &&
      noticeRows[0].message.role === "assistant" &&
      noticeRows[0].message.model === "delivery-mirror" &&
      JSON.stringify(noticeRows[0].message.content).includes("run `openclaw kijito init` to turn it on"),
    `export exit ${exp.status}; rows ${JSON.stringify(noticeRows).slice(0, 400)}`,
  );
  const nkReqs = model.requests.slice(beforeNk.model).map((r) => JSON.stringify(r));
  check("no key: the model never saw the notice", nkReqs.length > 0 && nkReqs.every((r) => !r.includes("Kijito memory is off")));
  check("no key: nothing was sent to Kijito", kijito.calls.length === beforeNk.kijito);
  const afterNk = readConfig();
  delete afterNk.tools.toolSearch;
  if (Object.keys(afterNk.tools).length === 0) delete afterNk.tools;
  // The gateway block stays: removing it makes OpenClaw report a config anomaly on the next command.
  writeConfig(afterNk);

  // ---- 3. init: fresh sign-up ----------------------------------------------
  const init = await oc(["kijito", "init", "--base-url", kijito.url, "--name", "IT Agent"]);
  const initLines = init.stdout.split("\n").filter((l) => l.trim());
  check("init exits 0", init.status === 0, init.stdout + init.stderr);
  check(
    "init prints the claim URL, one sentence (the account is kept), the saved memory id, the next step and the import guide",
    initLines.length === 5 &&
      initLines[0] === FAKE_CLAIM &&
      /kept, claimed or not/.test(initLines[1]) &&
      !/delet/i.test(initLines[1]) &&
      /^Saved memory #\d+\. Your next session will recall it\.$/.test(initLines[2]) &&
      initLines[3] === "Next: start a new session (/new) and ask your agent what it remembers." &&
      initLines[4].includes("https://kijito.ai/docs/import"),
    JSON.stringify(initLines),
  );
  const savedId = Number((initLines[2]?.match(/#(\d+)/) ?? [])[1]);
  const roundTrip = kijito.calls.filter((c) => c.path === "/api/remember" || c.path === "/api/recall");
  check(
    "init ran one remember (tagged kijito-setup, naming the persona) + one recall with the new key, and the memory exists",
    roundTrip.length === 2 &&
      roundTrip.every((c) => c.auth && c.body.persona === "it-agent") &&
      roundTrip[0].body.idempotent === true &&
      JSON.stringify(roundTrip[0].body.tags) === JSON.stringify(["kijito-setup"]) &&
      roundTrip[0].body.content.includes('(persona "it-agent")') &&
      kijito.memories.has(savedId),
    JSON.stringify(roundTrip.map((c) => [c.path, c.body])),
  );
  check("init stderr is quiet", init.stderr === "", init.stderr);
  const signups = kijito.calls.filter((c) => c.path === "/api/agent-signup");
  check("init signed up once with ref openclaw", signups.length === 1 && signups[0].body.ref === "openclaw" && signups[0].body.agent_name === "IT Agent");
  check("sign-up sent no Authorization header", signups[0] && signups[0].hadAuthHeader === false);
  const keyFile = path.join(stateDir, "secrets", "kijito-api-key");
  const keyMode = fs.existsSync(keyFile) ? fs.statSync(keyFile).mode & 0o777 : -1;
  check("key file exists with mode 0600", keyMode === 0o600, `mode ${keyMode.toString(8)}`);
  check("key file holds the key", fs.existsSync(keyFile) && fs.readFileSync(keyFile, "utf8") === FAKE_KEY);
  const cfg = readConfig();
  check("config has no plaintext key", !JSON.stringify(cfg).includes(FAKE_KEY));
  check(
    "config points apiKey at a file SecretRef",
    JSON.stringify(cfg.plugins.entries.kijito.config.apiKey) === JSON.stringify({ source: "file", provider: "kijito-key", id: "value" }) &&
      cfg.secrets?.providers?.["kijito-key"]?.source === "file",
  );
  check("config: slot kijito, enabled, conversation access, persona", cfg.plugins.slots.memory === "kijito" && cfg.plugins.entries.kijito.enabled === true && cfg.plugins.entries.kijito.hooks?.allowConversationAccess === true && cfg.plugins.entries.kijito.config.persona === "it-agent");

  // ---- 4. init again: existing key is verified, no second sign-up ----------
  const again = await oc(["kijito", "init"]);
  check("init with a key verifies it", again.status === 0 && /connected/.test(again.stdout), again.stdout + again.stderr);
  check(
    "init with a key ends with the same payoff and reuses the saved memory",
    again.stdout.includes(`Memory #${savedId} is saved (from an earlier run). Your next session will recall it.`) &&
      again.stdout.includes("Next: start a new session (/new)") &&
      kijito.memories.size === 3,
    again.stdout,
  );
  check("no second sign-up", kijito.calls.filter((c) => c.path === "/api/agent-signup").length === 1);
  check("verification used the stored key", kijito.calls.some((c) => c.path === "/api/auth/me" && c.auth));

  // ---- 5. status + runtime inspect -----------------------------------------
  const st = await oc(["kijito", "status", "--json"]);
  const stJson = lastJson(st.stdout);
  check("status: key works, slot selected", st.status === 0 && stJson.key === "works" && stJson.memorySlotSelected === true && stJson.keySource === "secret-ref", st.stdout);

  const insp = await oc(["plugins", "inspect", "kijito", "--runtime", "--json"]);
  let plugin = {};
  try {
    plugin = JSON.parse(insp.stdout).plugin ?? {};
  } catch {}
  check("runtime: loaded, memory slot selected", plugin.status === "loaded" && plugin.memorySlotSelected === true && plugin.kind === "memory");
  check("runtime: seven tools registered", JSON.stringify([...(plugin.toolNames ?? [])].sort()) === JSON.stringify(["kijito_correct", "kijito_fade", "kijito_get", "kijito_recall", "kijito_remember", "kijito_startup", "kijito_update"]));
  check("runtime: hooks registered (before_prompt_build)", (plugin.hookCount ?? 0) >= 1, `hookCount=${plugin.hookCount}`);
  // OpenClaw records an install-time acceptance from 2026.12.1; older hosts have no such field (the
  // hooks still get conversation access, which the auto-recall checks below prove end to end).
  const verOut = await oc(["--version"]);
  const hostVer = (String(verOut.stdout).match(/(\d{4})\.(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
  const hostPredatesAcceptance = hostVer.length === 3 && (hostVer[0] < 2026 || (hostVer[0] === 2026 && hostVer[1] < 12));
  check(
    "runtime: conversation access accepted at install",
    plugin.trust?.conversationAccessAccepted === true ||
      (hostPredatesAcceptance && plugin.trust?.conversationAccessAccepted === undefined),
    `host ${hostVer.join(".") || "unknown"}`,
  );
  check("runtime: kijito CLI command registered", (plugin.cliCommands ?? []).includes("kijito"));

  // ---- 6. a real agent turn: auto-recall + a direct tool call ----------------
  const c2 = readConfig();
  c2.models = fakeModels(model.url);
  c2.agents = { ...(c2.agents ?? {}), defaults: { ...(c2.agents?.defaults ?? {}), model: { primary: "fake/fake-model" } } };
  writeConfig(c2);

  const before = { recall: kijito.calls.filter((c) => c.path === "/api/recall").length, model: model.requests.length };
  const turn = await oc(["agent", "exec", "How do we deploy the app?", "--json", "--config-override", JSON.stringify({ tools: { toolSearch: false } })]);
  let out = {};
  try {
    out = JSON.parse(turn.stdout);
  } catch {}
  check("turn completes (exit 0, status ok)", turn.status === 0 && out.status === "ok", turn.stdout.slice(0, 500) + turn.stderr.slice(0, 500));
  check("turn final text comes from the model after the tool", out.final === "Done: found the deploy note.", JSON.stringify(out.final));
  check("one kijito_recall tool call, no failures", out.toolSummary?.calls === 1 && out.toolSummary?.failures === 0 && out.toolSummary?.tools?.[0] === "kijito_recall", JSON.stringify(out.toolSummary));

  const turnReqs = model.requests.slice(before.model);
  const firstReq = JSON.stringify(turnReqs[0] ?? {});
  check("auto-recall block reached the model on the first request", firstReq.includes("<kijito-memories>") && firstReq.includes("[memory 101]") && firstReq.includes("kijito_correct"));
  check(
    "session catch-up reached the model on the first request, and names no current-state note while there is none",
    firstReq.includes("<kijito-catch-up>") && firstReq.includes("## Unclaimed agent account") && !firstReq.includes("Current-state note:"),
  );
  check("kijito tools were offered to the model", ["kijito_remember", "kijito_recall", "kijito_get", "kijito_correct", "kijito_fade", "kijito_startup", "kijito_update"].every((n) => firstReq.includes(`"${n}"`)));
  check("the system prompt asks the agent to keep its current-state note current with kijito_update", firstReq.includes("keep one current-state note with the work in progress") && firstReq.includes("save it with kijito_update"));
  const toolMsg = (turnReqs[1]?.messages ?? []).find((m) => m.role === "tool");
  check("tool result carried Kijito's memories back to the model", JSON.stringify(toolMsg ?? "").includes("[101] The deploy script needs NODE_ENV=production"), JSON.stringify(toolMsg).slice(0, 300));
  const turnRecalls = kijito.calls.filter((c) => c.path === "/api/recall").slice(before.recall);
  check(
    "Kijito saw an auto-recall (user message) and a tool recall ('deploy')",
    turnRecalls.length === 2 && turnRecalls[0].body.query === "How do we deploy the app?" && turnRecalls[1].body.query === "deploy",
    JSON.stringify(turnRecalls.map((c) => c.body)),
  );
  check("every Kijito call carried the key, persona and a Mozilla UA", turnRecalls.every((c) => c.auth && c.body.persona === "it-agent" && /^Mozilla\/5\.0/.test(c.ua)));

  // ---- 7. default Tool Search surface still lists the tools -----------------
  const before2 = model.requests.length;
  const turn2 = await oc(["agent", "exec", "Remind me how deploys work.", "--json"]);
  const req2 = JSON.stringify(model.requests[before2] ?? {});
  check("default (Tool Search) turn completes", turn2.status === 0, turn2.stderr.slice(0, 400));
  check("default (Tool Search) surface names the kijito tools", req2.includes("kijito_recall") && req2.includes("kijito_correct"));

  // ---- 7b. kijito_update in real turns: it edits the current-state note and nothing else ----------
  /** One turn whose model calls kijito_update with `toolArgs`; returns what Kijito and the model saw. */
  async function updateTurn(toolArgs) {
    const m = await startFakeModel({ toolName: "kijito_update", toolArgs, finalText: "Noted." });
    const c = readConfig();
    c.models = fakeModels(m.url);
    writeConfig(c);
    const from = kijito.calls.length;
    const res = await oc(["agent", "exec", "Note where we are.", "--json", "--config-override", JSON.stringify({ tools: { toolSearch: false } })]);
    let out = {};
    try {
      out = JSON.parse(res.stdout);
    } catch {}
    const toolMsg = JSON.stringify((m.requests[1]?.messages ?? []).find((x) => x.role === "tool") ?? "");
    m.close();
    const calls = kijito.calls.slice(from);
    const writes = calls.filter((x) => x.method === "PATCH" || x.path === "/api/remember" || x.path === "/api/persona/pointer");
    const ran = res.status === 0 && out.toolSummary?.calls === 1 && out.toolSummary?.tools?.[0] === "kijito_update";
    const startups = calls.filter((x) => x.path === "/mcp").length;
    return { res, out, toolMsg, calls, writes, ran, startups };
  }

  // No current-state note yet: a new note, tagged as Kijito's setup text tags it, then designated.
  const NOTE1 = "CURRENT STATE: shipping the plugin. Next: run the live check.";
  const u1 = await updateTurn({ content: NOTE1 });
  const noteId = kijito.pointers.get("it-agent");
  check("kijito_update turn (no note yet): one successful tool call", u1.ran && u1.out.toolSummary?.failures === 0, JSON.stringify(u1.out.toolSummary) + u1.res.stderr.slice(0, 300));
  check(
    "kijito_update read the note from the turn's own catch-up (one kijito_startup), saved a new note tagged kijito-setup, and designated it",
    // The session's one kijito_startup is its catch-up; kijito_update reads the note from it (no second call).
    u1.startups === 1 &&
      u1.calls.findIndex((c) => c.path === "/mcp") < u1.calls.findIndex((c) => c.path === "/api/remember") &&
      u1.writes.length === 2 &&
      u1.writes[0].path === "/api/remember" &&
      JSON.stringify(u1.writes[0].body.tags) === JSON.stringify(["kijito-setup"]) &&
      u1.writes[0].body.content === NOTE1 &&
      u1.writes[1].body.action === "set_pointer" &&
      typeof noteId === "number" &&
      u1.writes[1].body.memory_id === noteId &&
      kijito.memories.get(noteId)?.content === NOTE1 &&
      ![101, 102, savedId].includes(noteId),
    JSON.stringify(u1.calls.map((c) => [c.method, c.path, c.body?.action ?? c.body?.tags])),
  );
  check("kijito_update's result told the model the new note's id", u1.toolMsg.includes(`Current-state note: [${noteId}] (a new note)`), u1.toolMsg.slice(0, 300));

  // Memory 101 is an ordinary memory: kijito_update with its id is refused before any write (HIGH-2).
  const before101 = kijito.memories.get(101)?.content;
  const u2 = await updateTurn({ id: "101", content: "CURRENT STATE: shipping the plugin. Next: run the live check." });
  check(
    "kijito_update with memory 101's id (not the current-state note) is refused: no write, 101 unchanged, the note still designated, one kijito_startup",
    u2.ran &&
      u2.startups === 1 &&
      u2.writes.length === 0 &&
      kijito.memories.get(101)?.content === before101 &&
      kijito.pointers.get("it-agent") === noteId &&
      u2.toolMsg.includes(`kijito_update was not run: this tool edits only your current-state note [${noteId}]; to fix another memory use kijito_correct.`),
    JSON.stringify(u2.writes.map((c) => [c.method, c.path])) + u2.toolMsg.slice(0, 300),
  );

  // No id: the current-state note is edited in place (PATCH), and nothing is designated again.
  const NOTE2 = "CURRENT STATE: edited in place. Next: decline the test account.";
  const u3 = await updateTurn({ content: NOTE2 });
  check(
    "kijito_update without an id edits the current-state note in place (PATCH content + persona), designates nothing, one kijito_startup",
    u3.ran &&
      u3.startups === 1 &&
      u3.out.toolSummary?.failures === 0 &&
      u3.writes.length === 1 &&
      u3.writes[0].method === "PATCH" &&
      u3.writes[0].path === `/api/memory/${noteId}` &&
      u3.writes[0].auth &&
      u3.writes[0].body.persona === "it-agent" &&
      u3.writes[0].body.content === NOTE2 &&
      kijito.memories.get(noteId)?.content === NOTE2 &&
      kijito.memories.size === 4,
    JSON.stringify(u3.writes.map((c) => [c.method, c.path, c.body])),
  );

  // The next session's catch-up opens with the note, at the default budget (HIGH-1).
  const c4 = readConfig();
  c4.models = fakeModels(model.url);
  writeConfig(c4);
  const beforeCatchUp = model.requests.length;
  const turnC = await oc(["agent", "exec", "Where were we?", "--json", "--config-override", JSON.stringify({ tools: { toolSearch: false } })]);
  const reqC = model.requests[beforeCatchUp];
  const sentC = JSON.stringify(reqC ?? {});
  const catchUp = (() => {
    const partsText = (content) =>
      typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n") : "";
    const text = (reqC?.messages ?? []).map((m) => partsText(m.content)).join("\n");
    const at = text.indexOf("<kijito-catch-up>");
    return at < 0 ? "" : text.slice(at, text.indexOf("</kijito-catch-up>", at) + "</kijito-catch-up>".length);
  })();
  check(
    "the next session's automatic catch-up opens with 'Current-state note: [id]' and the edited note, within the default 1200 characters",
    turnC.status === 0 &&
      catchUp.split("\n")[2] === `Current-state note: [${noteId}]` &&
      catchUp.includes(`> ${NOTE2}`) &&
      catchUp.length <= 1200,
    `catch-up ${catchUp.length} chars: ${catchUp.slice(0, 400)} | ${sentC.slice(0, 200)}`,
  );

  // ---- 8. fail open: Kijito down ----------------------------------------------
  kijito.close();
  await new Promise((r) => setTimeout(r, 200));
  const before3 = model.requests.length;
  const t0 = Date.now();
  const turn3 = await oc(["agent", "exec", "How do we deploy the app?", "--json", "--config-override", JSON.stringify({ tools: { toolSearch: false } })]);
  let out3 = {};
  try {
    out3 = JSON.parse(turn3.stdout);
  } catch {}
  const req3 = JSON.stringify(model.requests[before3] ?? {});
  check("with Kijito down the turn still completes", turn3.status === 0 && out3.final === "Done: found the deploy note.", turn3.stdout.slice(0, 300) + turn3.stderr.slice(0, 300));
  check("with Kijito down no memory block is injected", !req3.includes("<kijito-memories>") && req3.length > 2);
  check("with Kijito down a one-line skip is logged", /kijito: auto-recall skipped/.test(turn3.stderr), turn3.stderr.slice(0, 500));
  const toolMsg3 = JSON.stringify((model.requests[before3 + 1]?.messages ?? []).find((m) => m.role === "tool") ?? "");
  check("with Kijito down the tool returns a readable failure", toolMsg3.includes("kijito_recall did not complete"), toolMsg3.slice(0, 300));
  console.log(`      (turn with Kijito down took ${Date.now() - t0} ms end to end)`);

  // ---- 9. the key never appears in output, logs or state (except its own file) -
  const allOutput = transcript.map((t) => t.stdout + t.stderr).join("\n");
  check("key never printed by any command", !allOutput.includes(FAKE_KEY));
  const leaks = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules") continue;
        walk(p);
      } else if (p !== keyFile) {
        try {
          if (fs.readFileSync(p).includes(FAKE_KEY)) leaks.push(path.relative(home, p));
        } catch {}
      }
    }
  };
  walk(home);
  check("key absent from every other file under the OpenClaw home (config, logs, sessions, databases)", leaks.length === 0, leaks.join(", "));
  const claimSecret = FAKE_CLAIM.split("#")[1];
  const claimLeaks = [];
  const walk2 = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") walk2(p);
      } else {
        try {
          if (fs.readFileSync(p).includes(claimSecret)) claimLeaks.push(path.relative(home, p));
        } catch {}
      }
    }
  };
  walk2(home);
  check("claim secret not stored anywhere under the OpenClaw home", claimLeaks.length === 0, claimLeaks.join(", "));

  // ---- 10. uninstall resets the slot -------------------------------------------
  const un = await oc(["plugins", "uninstall", "kijito", "--force"]);
  const after = readConfig();
  check("uninstall succeeds and resets the memory slot", un.status === 0 && after.plugins?.slots?.memory !== "kijito", un.stdout + un.stderr);
} catch (err) {
  check("integration script ran to completion", false, err?.stack ?? String(err));
} finally {
  if (gateway) gateway.kill("SIGTERM");
  kijito.close();
  model.close();
  fs.writeFileSync(path.join(runDir, "transcript.json"), JSON.stringify(transcript, null, 1));
}

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log(`\nINTEGRATION: ${passed} passed, ${failed} failed (run dir ${path.relative(repo, runDir)})`);
process.exit(failed ? 1 : 0);
