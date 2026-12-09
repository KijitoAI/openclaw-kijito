#!/usr/bin/env node
// Real-OpenClaw integration test. Installs the packed plugin into an isolated
// OpenClaw home (nothing touches ~/.openclaw), runs `openclaw kijito init` against
// a local fake Kijito, then runs real agent turns against a scripted local model.
//
// Requires: `npm run build` first, and OpenClaw installed at
// .openclaw-test/oc/node_modules/openclaw (see README "Development").

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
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

  // ---- 3. init: fresh sign-up ----------------------------------------------
  const init = await oc(["kijito", "init", "--base-url", kijito.url, "--name", "IT Agent"]);
  const initLines = init.stdout.split("\n").filter((l) => l.trim());
  check("init exits 0", init.status === 0, init.stdout + init.stderr);
  check(
    "init prints only the claim URL and one sentence",
    initLines.length === 2 && initLines[0] === FAKE_CLAIM && /claim/.test(initLines[1]) && /30 days/.test(initLines[1]),
    JSON.stringify(initLines),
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
  check("runtime: six tools registered", JSON.stringify([...(plugin.toolNames ?? [])].sort()) === JSON.stringify(["kijito_correct", "kijito_fade", "kijito_get", "kijito_recall", "kijito_remember", "kijito_startup"]));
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
  c2.models = {
    providers: {
      fake: {
        baseUrl: model.url,
        api: "openai-completions",
        apiKey: "not-a-real-key",
        models: [{ id: "fake-model", name: "Fake", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
      },
    },
  };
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
  check("session catch-up reached the model on the first request", firstReq.includes("<kijito-catch-up>") && firstReq.includes("CURRENT STATE: testing the OpenClaw plugin"));
  check("kijito tools were offered to the model", ["kijito_remember", "kijito_recall", "kijito_get", "kijito_correct", "kijito_fade", "kijito_startup"].every((n) => firstReq.includes(`"${n}"`)));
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
  kijito.close();
  model.close();
  fs.writeFileSync(path.join(runDir, "transcript.json"), JSON.stringify(transcript, null, 1));
}

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log(`\nINTEGRATION: ${passed} passed, ${failed} failed (run dir ${path.relative(repo, runDir)})`);
process.exit(failed ? 1 : 0);
