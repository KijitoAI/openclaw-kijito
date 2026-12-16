// Local fakes for the integration test: a Kijito API and an OpenAI-compatible
// model endpoint whose replies are scripted. Nothing here talks to the internet.

import fs from "node:fs";
import http from "node:http";

/** Texts kijito_startup sends, copied from the Kijito engine (the unit tests use the same file). */
const STARTUP_TEXTS = JSON.parse(fs.readFileSync(new URL("../test/fixtures/kijito-startup.json", import.meta.url), "utf8"));

let fenceNonce = 0;
function fence(body, { id, source, trust = "memory-content", inline = false }) {
  const n = `n${(++fenceNonce).toString(16).padStart(8, "0")}`;
  const open = `⟦UNTRUSTED${id !== undefined ? ` id=${id}` : ""} src=${source} trust=${trust} n=${n}⟧`;
  const close = `⟦/UNTRUSTED n=${n}⟧`;
  return inline ? `${open} ${body.split(/\s+/).join(" ")} ${close}` : `${open}\n${body}\n${close}`;
}

/**
 * A kijito_startup reply in Kijito's real order and size: the unclaimed-account notice, the 2,717-character
 * usage guide, the identity section, then the persona's current-state section (or the line saying none is
 * designated), then recall.
 */
export function startupText({ persona, pointer, recall = [] }) {
  const sections = [STARTUP_TEXTS.accountNotice, STARTUP_TEXTS.essentialGuide];
  sections.push(["## Your Identity\n", `Persona: ${fence(persona, { source: "persona-label", trust: "persona-label", inline: true })}`, "Project: (global)"].join("\n"));
  if (pointer) {
    sections.push(
      [
        `## Your current state (pointer [${pointer.id}])\n`,
        `${STARTUP_TEXTS.fencePreamble}\n`,
        `${STARTUP_TEXTS.pointerDesignated}\n`,
        `[${pointer.id}] imp=0.50 (2026-12-15T10:00:00+00:00)`,
        fence(pointer.content, { id: pointer.id, source: `persona:${persona}` }),
      ].join("\n"),
    );
  }
  const nudge = pointer ? "" : `\n${STARTUP_TEXTS.noPointerNudge.replaceAll("{persona}", persona)}`;
  sections.push(
    `## Your Session\nPersona: ${persona}\nProject: (global)\nForgetting: halflife=30d, permanent threshold=0.85\n` +
      `Capabilities: full (recall, remember, update, correct, fade, dream, hive)${nudge}`,
  );
  if (recall.length) {
    sections.push("## Recall\n\n" + recall.map((m) => `[${m.id}] 0.812 ${persona}: ${fence(m.content, { id: m.id, source: `persona:${m.owner ?? persona}` })}`).join("\n"));
  }
  return sections.join("\n\n");
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

/** Fake Kijito. Issues one key on sign-up and checks it on every authenticated call. */
export async function startFakeKijito({ key, claimUrl }) {
  const calls = [];
  /** persona -> designated current-state memory id (POST /api/persona/pointer set_pointer). */
  const pointers = new Map();
  const memories = new Map([
    [101, { id: 101, score: 0.83, content: "The deploy script needs NODE_ENV=production or the build skips minification.", owner: "it-agent" }],
    [102, { id: 102, score: 0.55, content: "Integration-test persona prefers short answers.", owner: "it-agent" }],
  ]);
  let nextId = 500;
  const server = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : undefined;
    const url = new URL(req.url, "http://x");
    const call = { method: req.method, path: url.pathname, query: url.search, ua: req.headers["user-agent"], auth: req.headers.authorization === `Bearer ${key}`, hadAuthHeader: Boolean(req.headers.authorization), body };
    calls.push(call);
    if (req.method === "POST" && url.pathname === "/api/agent-signup") {
      return send(res, 201, { api_key: key, claim_url: claimUrl, next_step: "Give your person the claim link.", delete_after_idle_days: 30 });
    }
    if (!call.auth) return send(res, 401, { error: "Invalid token", code: "unauthenticated" });
    if (url.pathname === "/api/auth/me") return send(res, 200, { user: { id: "it" } });
    if (url.pathname === "/api/recall") return send(res, 200, { result: [...memories.values()], count: memories.size });
    if (url.pathname === "/api/remember") {
      // Like Kijito: with idempotent, an exact repeat under the same persona returns the memory already saved.
      const twin = body.idempotent ? [...memories.values()].find((m) => m.content === body.content && m.owner === body.persona) : undefined;
      if (twin) {
        return send(res, 200, { result: `Deduplicated — NO new memory was created. Returned id [${twin.id}] is an EXISTING memory (reinforced, not rewritten).` });
      }
      const id = nextId++;
      memories.set(id, { id, score: 0.5, content: body.content, owner: body.persona, ...(body.tags ? { tags: body.tags } : {}) });
      return send(res, 200, { result: `Remembered [${id}] for ${body.persona}.` });
    }
    if (req.method === "POST" && url.pathname === "/api/persona/pointer") {
      const mem = memories.get(Number(body.memory_id));
      if (body.action !== "set_pointer" || !mem) return send(res, 404, { error: "not found", code: "not_found" });
      if (mem.owner !== body.persona) return send(res, 403, { error: "not yours", code: "permission_denied" });
      pointers.set(body.persona, mem.id);
      return send(res, 200, { result: `Current-state pointer for ${body.persona} is now [${mem.id}].` });
    }
    if (url.pathname === "/mcp") {
      // Like Kijito: the persona's designated note comes first, after the guide and identity.
      const persona = body.params?.arguments?.persona ?? "";
      const pointerId = pointers.get(persona);
      const note = pointerId !== undefined ? memories.get(pointerId) : undefined;
      const text = startupText({
        persona,
        pointer: note ? { id: note.id, content: note.content } : undefined,
        recall: [...memories.values()].filter((m) => m.id !== pointerId).slice(0, 2),
      });
      return send(res, 200, { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
    }
    const m = /^\/api\/memory\/(\d+)$/.exec(url.pathname);
    if (m) {
      const mem = memories.get(Number(m[1]));
      if (!mem) return send(res, 404, { error: "not found", code: "not_found" });
      if (req.method === "PATCH") {
        if (mem.owner !== body.persona) return send(res, 403, { error: "not yours", code: "permission_denied" });
        mem.content = body.content;
        return send(res, 200, { result: `Updated [${mem.id}]` });
      }
      return send(res, 200, { result: `[${mem.id}] ${mem.content}` });
    }
    return send(res, 404, { error: "unknown route", code: "not_found" });
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, calls, memories, pointers, close: () => server.close() };
}

/**
 * Fake OpenAI-compatible chat model. Request 1: asks for one tool call. Request 2
 * (after the tool result): answers with text. Every request body is recorded.
 */
export async function startFakeModel({ toolName, toolArgs, finalText }) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    const url = new URL(req.url, "http://x");
    if (!url.pathname.endsWith("/chat/completions")) {
      if (url.pathname.endsWith("/models")) return send(res, 200, { object: "list", data: [{ id: "fake-model", object: "model" }] });
      return send(res, 404, { error: { message: `fake model: no route ${url.pathname}` } });
    }
    const body = JSON.parse(raw);
    requests.push(body);
    const sawToolResult = (body.messages ?? []).some((m) => m.role === "tool");
    const id = `chatcmpl-${requests.length}`;
    const created = Math.floor(Date.now() / 1000);
    const toolCall = { index: 0, id: "call_1", type: "function", function: { name: toolName, arguments: JSON.stringify(toolArgs) } };
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const chunk = (delta, finish) =>
        res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`);
      if (!sawToolResult) {
        chunk({ role: "assistant", content: null, tool_calls: [toolCall] });
        chunk({}, "tool_calls");
      } else {
        chunk({ role: "assistant", content: finalText });
        chunk({}, "stop");
      }
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: "fake-model", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    const message = sawToolResult
      ? { role: "assistant", content: finalText }
      : { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: toolCall.function }] };
    send(res, 200, {
      id,
      object: "chat.completion",
      created,
      model: "fake-model",
      choices: [{ index: 0, message, finish_reason: sawToolResult ? "stop" : "tool_calls" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}/v1`, requests, close: () => server.close() };
}
