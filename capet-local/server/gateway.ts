import { createHash, randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StringDecoder } from "node:string_decoder";
import { BASALT_DIED, basaltRoute, pipeBasalt, withoutGrammar } from "./basalt";
import { ENGINE_PORT, GATEWAY_PORT } from "./paths";
import { nudge, shouldNudge, shouldStop, stopResponse, stopText, trailingRepeat } from "./loopguard";
import { callStarted, callTimings, type CallHandle, type LlamaTimings } from "./stats";

/**
 * Stable endpoint for agents. Starts the engine on the first request (so VRAM
 * stays free until an agent actually talks), rewrites requests the Qwen chat
 * template rejects, and records activity for idle unloading.
 */
export interface GatewayHooks {
  onListening(): void;
  listModels(): Promise<Array<{
    id: string;
    label: string;
    contextWindow: number;
    vision: boolean;
    reasoningEfforts: string[] | null;
  }>>;
  /**
   * Make sure the engine is ready, on `requested` when that is a downloaded model, and
   * return the model id it serves. `idle` tells when no call is in flight: a model swap
   * waits for it. `since`: stops() when the call arrived, one asked for since then cancels it.
   */
  ensureEngine(requested: string | null, idle: () => boolean, gone: () => boolean, since?: number): Promise<string>;
  /** How many times the user stopped the engine. */
  stops?(): number;
  /** Model the engine serves right now, or null while it is stopped or loading. */
  loadedModel(): string | null;
  streamerFiles?(): boolean;
  onActivity(): void;
  /** The last call in flight just ended. */
  onIdle(): void;
  /** Reasoning token cap for a request's effort level, or null for no cap. */
  reasoningBudget(effort: string | null): Promise<number | null>;
  /** Thinking markers of the loaded model, when llama.cpp cannot find them itself. */
  reasoningTags?(): { start: string; end: string } | null;
  /** Whether the running engine loaded its vision projector. */
  vision(): boolean;
  /** Sampling for the loaded model, or null before it loads. */
  sampling(): Record<string, number> | null;
  /** Reasoning levels the loaded model's chat template accepts, or null when it takes none. */
  efforts(): string[] | null;
  /** Key the engine demands on its own port, so nothing but the gateway can use it. */
  engineKey(): string;
  /** Active inference backend ("llama" by default, "ortaria" for ds4-server, "strata" for Strata, "basalt"). */
  engine?: () => "llama" | "ortaria" | "strata" | "basalt";
  /** Local control API under /capet/ for scripted tests (127.0.0.1 only). */
  admin(method: string, path: string, body: unknown): Promise<unknown>;
}

/** Without the charset, Windows PowerShell (install.ps1) reads French text as Latin-1. */
const JSON_TYPE = "application/json; charset=utf-8";

let server: Server | null = null;
/** Requests being served by the engine. */
let inFlight = 0;

/** Why the gateway is not listening (port taken by another program), or null. */
let listenError: string | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let stopped = false;

/** Calls waiting for the engine, in arrival order (see handle()). */
let queue: Promise<void> = Promise.resolve();

/** The last calls agents made: what they asked for and what served them. Helps support. */
const recent: string[] = [];
function note(req: IncomingMessage, requested: string | null, served: string): void {
  recent.push(`${new Date().toISOString().slice(11, 19)} ${req.method} ${req.url} demandé=${requested ?? "-"} servi=${served}`);
  if (recent.length > 40) recent.shift();
}
export function recentCalls(): string[] {
  return recent;
}

/** Calls the engine is serving right now (a model swap waits for 0). */
export function callsInFlight(): number {
  return inFlight;
}

export function gatewayError(): string | null {
  return listenError;
}

/** Listen, and keep trying every 10 s while the port is taken: the UI shows why meanwhile. */
export function startGateway(hooks: GatewayHooks): void {
  stopped = false;
  listen(hooks).then(
    () => (listenError = null),
    (error: NodeJS.ErrnoException) => {
      listenError =
        error.code === "EADDRINUSE"
          ? `Le port ${GATEWAY_PORT} est déjà utilisé par un autre programme : l'agent IA locale ne peut pas démarrer. Ferme ce programme (ou redémarre le PC) ; l'IA locale réessaie toute seule.`
          : `La passerelle de l'IA locale n'a pas démarré : ${error.message}`;
      console.error(`[capet-local] gateway on :${GATEWAY_PORT} failed`, error);
      if (!stopped) retry = setTimeout(() => startGateway(hooks), 10_000);
    },
  );
}

function listen(hooks: GatewayHooks): Promise<void> {
  if (server) return Promise.resolve();
  const srv = createServer((req, res) => {
    handle(req, res, hooks).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) res.writeHead(503, { "content-type": JSON_TYPE });
      res.end(JSON.stringify({ error: { message: `IA locale indisponible : ${message}` } }));
    });
  });
  server = srv;
  return new Promise((resolve, reject) => {
    srv.once("error", (error) => {
      server = null;
      reject(error);
    });
    srv.listen(GATEWAY_PORT, "127.0.0.1", () => {
      if (server === srv && !stopped) hooks.onListening();
      resolve();
    });
  });
}

export function stopGateway(): void {
  stopped = true;
  if (retry) clearTimeout(retry);
  server?.close();
  // Keep-alive connections from agents would hold the port through a plugin reload.
  server?.closeAllConnections();
  server = null;
}

/**
 * Only local programs (the agent, the installer) may talk to the gateway. A web page open
 * in the user's browser can reach 127.0.0.1 too: without this check any site could stop
 * the engine, start a 19 GB download or use the model. Browsers mark such requests with
 * Origin or Sec-Fetch-Site, and a DNS-rebinding page arrives with its own Host.
 */
function fromBrowser(req: IncomingMessage): boolean {
  if (req.headers.origin) return true;
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "none" && site !== "same-origin") return true;
  const host = (req.headers.host ?? "").toLowerCase();
  return host !== `127.0.0.1:${GATEWAY_PORT}` && host !== `localhost:${GATEWAY_PORT}`;
}

async function handle(req: IncomingMessage, res: ServerResponse, hooks: GatewayHooks): Promise<void> {
  if (fromBrowser(req)) {
    req.resume();
    res.writeHead(403, { "content-type": JSON_TYPE });
    res.end(JSON.stringify({ error: { message: "IA locale : accès réservé aux programmes de cet ordinateur." } }));
    return;
  }
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": JSON_TYPE });
    res.end('{"status":"ok"}');
    return;
  }

  if (req.method === "GET" && req.url?.split("?")[0] === "/v1/models") {
    req.resume();
    const data = (await hooks.listModels()).map((model) => ({
      ...model,
      object: "model",
      created: 0,
      owned_by: "ia-locale",
    }));
    res.writeHead(200, { "content-type": JSON_TYPE });
    res.end(JSON.stringify({ object: "list", data }));
    return;
  }

  // Read on arrival: this call may wait minutes behind another one's load.
  const since = hooks.stops?.();
  const body = await readBody(req);

  if (req.url?.startsWith("/capet/")) {
    try {
      const input = body.length > 0 ? JSON.parse(body.toString("utf8")) : {};
      const result = await hooks.admin(req.method ?? "GET", req.url.slice("/capet/".length), input);
      res.writeHead(200, { "content-type": JSON_TYPE });
      res.end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(400, { "content-type": JSON_TYPE });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
    return;
  }

  hooks.onActivity();
  let json: Record<string, unknown> | null = null;
  if (body.length > 0 && req.headers["content-type"]?.includes("json")) {
    try {
      json = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    } catch {
      // Not JSON after all: forward untouched.
    }
  }
  // A model stuck repeating the same tool call: end the turn here, without the engine.
  const repeat = json && Array.isArray(json.messages) ? trailingRepeat(json.messages) : null;
  if (json && repeat && shouldStop(repeat)) {
    const options = json.stream_options as { include_usage?: unknown } | undefined;
    const answer = stopResponse(
      stopText(repeat),
      typeof json.model === "string" ? json.model : "local",
      json.stream === true,
      options?.include_usage === true,
    );
    note(req, typeof json.model === "string" ? json.model : null, `boucle arrêtée (${repeat.count} fois)`);
    res.writeHead(200, { "content-type": answer.type, "cache-control": "no-cache" });
    res.end(answer.body);
    return;
  }
  // The model the agent's picker is on. The engine holds one model: when the agent asks for
  // another downloaded one, it is loaded in its place, once the calls in flight are done
  // (they would be cut otherwise). Then hold the engine for this call.
  const requested = json && Array.isArray(json.messages) && typeof json.model === "string" ? json.model : null;
  // The agent can give up while its call waits for a model to load (interrupted, model
  // changed again): listen from now on. A call counted after its connection closed would
  // never be released, and every later model swap would wait for it forever.
  let gone = false;
  let held = false;
  const release = () => {
    if (!held) return;
    held = false;
    inFlight -= 1;
    if (inFlight === 0) hooks.onIdle();
  };
  res.on("close", () => {
    gone = true;
    release();
  });
  // One call at a time decides what the engine holds. Two calls asking for two different
  // models at once (two agents, or an agent and one of its helpers) would otherwise each
  // cancel the other's load, forever: first come, first served, the next one swaps after.
  const turn = queue;
  let done!: () => void;
  queue = new Promise<void>((resolve) => (done = resolve));
  let modelId: string;
  try {
    await turn;
    for (;;) {
      modelId = await hooks.ensureEngine(requested, () => inFlight === 0, () => gone, since);
      if (gone) {
        note(req, requested, "abandonné");
        return;
      }
      if (hooks.loadedModel() === modelId) break;
    }
    inFlight += 1;
    held = true;
  } finally {
    done();
  }
  note(req, requested, modelId);

  const isOrtaria = hooks.engine?.() === "ortaria";
  const isStrata = hooks.engine?.() === "strata";
  const isBasalt = hooks.engine?.() === "basalt";
  if (isBasalt && !basaltRoute(req.method, req.url)) {
    release();
    res.writeHead(404, { "content-type": JSON_TYPE });
    res.end(JSON.stringify({ error: { message: "IA locale : cette adresse n'est pas ouverte aux agents avec le moteur Basalt." } }));
    return;
  }
  let payload = body;
  let isCompletion = false;
  if (json) {
    try {
      // OMP may also advertise tools contributed by the host. Keep the
      // original schemas, messages and required tool choices intact.
      if (hooks.streamerFiles?.() && Array.isArray(json.tools) &&
          (!json.tool_choice || json.tool_choice === "auto")) {
        const files = json.tools.filter((tool) =>
          ["read", "edit", "write"].includes(tool?.function?.name));
        if (files.length) json.tools = files;
      }
      const refused = isBasalt ? withoutGrammar(json) : null;
      if (refused) {
        release();
        res.writeHead(400, { "content-type": JSON_TYPE });
        res.end(JSON.stringify({ error: { message: refused } }));
        return;
      }
      rewrite(json, modelId);
      if (!hooks.vision()) dropImages(json);
      // An agent keeps the sampling of the model it was opened with (OMP sends it on every
      // request): after a model switch, Qwen3.6 would run at Swift's temperature 1.0.
      if (Array.isArray(json.messages)) Object.assign(json, hooks.sampling());
      // Repeating itself, not yet stopped: say so at the end of what the model reads.
      if (repeat && shouldNudge(repeat) && Array.isArray(json.messages)) {
        (json.messages as Message[]).push({ role: "user", content: nudge(repeat) });
      }
      if (Array.isArray(json.messages)) fitReasoningEffort(json, hooks.efforts());
      if (Array.isArray(json.messages) && isOrtaria) inlineOrtariaAssistantToolCalls(json);
      if (Array.isArray(json.messages) && !isOrtaria) await capReasoning(json, hooks, isStrata);
      isCompletion = Array.isArray(json.messages);
      // Running timings on every streamed chunk: feeds the live tok/s counter (llama.cpp only).
      if (isCompletion && json.stream === true && !isOrtaria && !isStrata) json.timings_per_token = true;
      payload = Buffer.from(JSON.stringify(json));
    } catch (error) {
      release();
      throw error;
    }
  }
  const call = isCompletion ? callStarted(conversationKey(payload)) : null;
  const convertOrtariaTools = isOrtaria && isCompletion;

  const headers: Record<string, string | string[] | undefined> = {
    ...req.headers,
    host: `127.0.0.1:${ENGINE_PORT}`,
    "content-length": String(payload.length),
  };
  if (!isOrtaria) headers.authorization = `Bearer ${hooks.engineKey()}`;
  /** The engine is gone before the end of its answer: free the call and close the answer, once. */
  let streaming = false;
  let lost = false;
  const engineLost = (message: string) => {
    if (lost) return;
    lost = true;
    release();
    if (res.destroyed || res.writableEnded) return;
    const error = JSON.stringify({ error: { message } });
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": JSON_TYPE });
      res.end(error);
    } else if (streaming) {
      res.end(`\n\ndata: ${error}\n\n`);
    } else {
      // Half an answer must not pass for a whole one.
      res.destroy();
    }
  };
  let endBasalt: (() => void) | null = null;
  const upstream = httpRequest(
    { host: "127.0.0.1", port: ENGINE_PORT, method: req.method, path: req.url, headers },
    (upstreamRes) => {
      streaming = !!upstreamRes.headers["content-type"]?.includes("text/event-stream");
      const cut = () => {
        if (!upstreamRes.complete) engineLost("Le moteur s'est arrêté pendant la réponse.");
      };
      // Basalt: pipeBasalt() ends a cut answer itself.
      if (!isBasalt) for (const event of ["aborted", "error", "close"]) upstreamRes.on(event, cut);
      if (convertOrtariaTools && (upstreamRes.statusCode ?? 502) === 200) {
        proxyOrtariaChat(upstreamRes, res, hooks.onActivity, json?.stream === true);
        return;
      }
      if (!isBasalt) res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      const sniff = call ? timingsSniffer(call) : null;
      upstreamRes.on("data", (chunk: Buffer) => {
        hooks.onActivity();
        sniff?.push(chunk);
      });
      upstreamRes.on("end", () => sniff?.end());
      if (isBasalt) {
        endBasalt = pipeBasalt(upstreamRes, res, req.url ?? "", call && ((t: LlamaTimings) => callTimings(call, t)));
        return;
      }
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", (error) => {
    if (endBasalt) {
      release();
      return endBasalt();
    }
    engineLost(isBasalt ? BASALT_DIED : res.headersSent ? "Le moteur s'est arrêté pendant la réponse." : error.message);
  });
  // The agent was interrupted: stop the engine's generation too. On the response, not the
  // request: a request's "close" fires once its body is read, long before this point.
  res.on("close", () => {
    if (!res.writableEnded) upstream.destroy();
  });
  upstream.end(payload);
}

/**
 * Identifies a conversation across its model calls: the system prompt and first user
 * message stay the same from one call to the next. Tells two agents' calls apart.
 */
/**
 * ds4-server emits Mistral v15 tool calls inline in `content` as
 * `[TOOL_CALLS]name[ARGS]{...}` (one or more calls). Parse them into standard
 * OpenAI `tool_calls` so Paseo, Orca and T3 Code execute tools natively.
 */
interface ParsedToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/**
 * ds4-server's native Mistral v15 prompt renderer ignores structured `assistant.tool_calls`
 * on follow-up turns. Serialize them back to `[TOOL_CALLS]name[ARGS]{...}` in `content`
 * so multi-turn agent histories stay intact.
 */
function inlineOrtariaAssistantToolCalls(json: Record<string, unknown>): void {
  const messages = json.messages;
  if (!Array.isArray(messages)) return;
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as Record<string, unknown>;
    if (msg.role !== "assistant" || !Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) continue;
    const parts: string[] = [];
    for (const tc of msg.tool_calls) {
      if (!tc || typeof tc !== "object") continue;
      const fn = (tc as { function?: { name?: unknown; arguments?: unknown } }).function;
      if (!fn || typeof fn.name !== "string" || !fn.name) continue;
      const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
      parts.push(`[TOOL_CALLS]${fn.name}[ARGS]${args}`);
    }
    if (parts.length === 0) continue;
    const existing = typeof msg.content === "string" ? msg.content.trimEnd() : "";
    msg.content = existing ? `${existing}\n${parts.join("")}` : parts.join("");
    delete msg.tool_calls;
  }
}

function parseMistralToolCalls(content: string): { text: string; toolCalls: ParsedToolCall[] } | null {
  const marker = "[TOOL_CALLS]";
  const first = content.indexOf(marker);
  if (first < 0) return null;
  const text = content.slice(0, first).trimEnd();
  const rest = content.slice(first);
  const re = /\[TOOL_CALLS\]([A-Za-z0-9_.:-]+)\[ARGS\]/g;
  const matches = [...rest.matchAll(re)];
  // Strict all-or-nothing: every `[TOOL_CALLS]` occurrence in `rest` must be a well-formed header starting at 0.
  const markerCount = rest.split(marker).length - 1;
  if (matches.length === 0 || matches.length !== markerCount || (matches[0]!.index ?? -1) !== 0) return null;
  const toolCalls: ParsedToolCall[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i]!;
    const name = m[1]!;
    const argStart = (m.index ?? 0) + m[0].length;
    const argEnd = i + 1 < matches.length ? (matches[i + 1]!.index ?? rest.length) : rest.length;
    const rawArgs = rest.slice(argStart, argEnd).trim();
    // Every tool call block must be valid JSON; abort conversion if any call is truncated/corrupt.
    try {
      JSON.parse(rawArgs);
    } catch {
      return null;
    }
    toolCalls.push({
      id: `call_ort_${i}_${randomBytes(4).toString("hex")}`,
      type: "function",
      function: { name, arguments: rawArgs },
    });
  }
  return toolCalls.length > 0 ? { text, toolCalls } : null;
}

function proxyOrtariaChat(upstreamRes: IncomingMessage, res: ServerResponse, onActivity: () => void, isStream: boolean): void {
  if (!isStream) {
    const chunks: Buffer[] = [];
    upstreamRes.on("data", (chunk: Buffer) => {
      onActivity();
      chunks.push(chunk);
    });
    upstreamRes.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let out = raw;
      try {
        const parsed = JSON.parse(raw) as {
          choices?: Array<{ message?: { content?: string | null; tool_calls?: ParsedToolCall[] }; finish_reason?: string | null }>;
        };
        const choice = parsed.choices?.[0];
        const content = choice?.message?.content;
        if (choice?.message && typeof content === "string" && !choice.message.tool_calls?.length && choice.finish_reason !== "length") {
          const extracted = parseMistralToolCalls(content);
          if (extracted) {
            choice.message.content = extracted.text || null;
            choice.message.tool_calls = extracted.toolCalls;
            choice.finish_reason = "tool_calls";
            out = JSON.stringify(parsed);
          }
        }
      } catch {
        // Keep upstream body as-is.
      }
      const buf = Buffer.from(out, "utf8");
      const outHeaders = { ...upstreamRes.headers, "content-length": String(buf.length) };
      delete outHeaders["transfer-encoding"];
      res.writeHead(200, outHeaders);
      res.end(buf);
    });
    return;
  }

  // Streaming SSE: forward reasoning_content and normal content immediately;
  // once `[TOOL_CALLS]` (or a potential prefix `[` of it) appears in delta.content,
  // buffer the rest of content and emit OpenAI delta.tool_calls on finish.
  const outHeaders = { ...upstreamRes.headers };
  delete outHeaders["content-length"];
  res.writeHead(200, outHeaders);

  const MARKER = "[TOOL_CALLS]";
  const utf8 = new StringDecoder("utf8");
  let lineBuf = "";
  let inToolBuf = false;
  let toolBuf = "";
  let templateChunk: Record<string, unknown> | null = null;

  const flushToolBuf = (asFinal: boolean, upstreamFinishReason: string | null = "stop") => {
    if (!toolBuf) return;
    const extracted = upstreamFinishReason === "length" ? null : parseMistralToolCalls(toolBuf);
    const base = templateChunk ?? { id: "chatcmpl-ortaria", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "mistral-5-nano" };
    if (extracted) {
      if (extracted.text) {
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: extracted.text }, finish_reason: null }] })}\n\n`);
      }
      const deltaCalls = extracted.toolCalls.map((tc, index) => ({ index, ...tc }));
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { tool_calls: deltaCalls }, finish_reason: null }] })}\n\n`);
      if (asFinal) {
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
      }
    } else {
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: toolBuf }, finish_reason: asFinal ? (upstreamFinishReason ?? "stop") : null }] })}\n\n`);
    }
    toolBuf = "";
    inToolBuf = false;
  };

  const handleLine = (line: string) => {
    if (!line.startsWith("data:")) {
      if (line.trim() !== "") res.write(`${line}\n`);
      return;
    }
    const payloadStr = line.slice(5).trim();
    if (payloadStr === "[DONE]") {
      if (inToolBuf) flushToolBuf(true);
      res.write("data: [DONE]\n\n");
      return;
    }
    try {
      const ev = JSON.parse(payloadStr) as {
        id?: string;
        object?: string;
        created?: number;
        model?: string;
        usage?: unknown;
        choices?: Array<{ index?: number; delta?: { content?: string; reasoning_content?: string; role?: string }; finish_reason?: string | null }>;
      };
      if (!templateChunk && ev.id) templateChunk = { id: ev.id, object: ev.object ?? "chat.completion.chunk", created: ev.created ?? 0, model: ev.model ?? "mistral-5-nano" };
      const choice = ev.choices?.[0];
      const delta = choice?.delta;
      const piece = typeof delta?.content === "string" ? delta.content : "";

      if (inToolBuf) {
        if (piece) toolBuf += piece;
        if (choice?.finish_reason) {
          flushToolBuf(true, choice.finish_reason);
          if (ev.usage) res.write(`data: ${JSON.stringify({ ...ev, choices: [] })}\n\n`);
        } else if (ev.usage && (!choice || !piece)) {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        }
        return;
      }

      if (piece) {
        const combined = toolBuf + piece;
        const idx = combined.indexOf(MARKER);
        if (idx >= 0) {
          const before = combined.slice(0, idx);
          if (before) {
            res.write(`data: ${JSON.stringify({ ...ev, choices: [{ ...choice, delta: { ...delta, content: before }, finish_reason: null }] })}\n\n`);
          }
          inToolBuf = true;
          toolBuf = combined.slice(idx);
          if (choice?.finish_reason) flushToolBuf(true, choice.finish_reason);
          return;
        }
        // Check if combined ends with a partial prefix of "[TOOL_CALLS]"
        let partialLen = 0;
        for (let k = Math.min(MARKER.length - 1, combined.length); k >= 1; k -= 1) {
          if (MARKER.startsWith(combined.slice(combined.length - k))) {
            partialLen = k;
            break;
          }
        }
        if (partialLen > 0) {
          const safe = combined.slice(0, combined.length - partialLen);
          toolBuf = combined.slice(combined.length - partialLen);
          if (safe) {
            res.write(`data: ${JSON.stringify({ ...ev, choices: [{ ...choice, delta: { ...delta, content: safe } }] })}\n\n`);
          }
          if (choice?.finish_reason && toolBuf) {
            res.write(`data: ${JSON.stringify({ ...ev, choices: [{ ...choice, delta: { content: toolBuf } }] })}\n\n`);
            toolBuf = "";
          }
          return;
        }
        if (toolBuf) {
          toolBuf = "";
          res.write(`data: ${JSON.stringify({ ...ev, choices: [{ ...choice, delta: { ...delta, content: combined } }] })}\n\n`);
          return;
        }
      } else if (choice?.finish_reason && toolBuf) {
        res.write(`data: ${JSON.stringify({ ...ev, choices: [{ ...choice, delta: { ...delta, content: toolBuf }, finish_reason: null }] })}\n\n`);
        toolBuf = "";
      }

      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    } catch {
      res.write(`${line}\n\n`);
    }
  };

  upstreamRes.on("data", (chunk: Buffer) => {
    onActivity();
    lineBuf += utf8.write(chunk);
    const lines = lineBuf.split(/\r?\n/);
    lineBuf = lines.pop() ?? "";
    for (const line of lines) handleLine(line);
  });
  upstreamRes.on("end", () => {
    lineBuf += utf8.end();
    if (lineBuf.trim()) handleLine(lineBuf);
    if (inToolBuf) flushToolBuf(true);
    res.end();
  });
}

function conversationKey(payload: Buffer): string | null {
  try {
    const { messages } = JSON.parse(payload.toString("utf8")) as { messages?: unknown[] };
    if (!Array.isArray(messages) || messages.length === 0) return null;
    return createHash("sha1").update(JSON.stringify(messages.slice(0, 2))).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Pull llama-server `timings` out of a response without altering it: SSE
 * chunks for streams (one data line per chunk), the whole JSON otherwise.
 */
function timingsSniffer(call: CallHandle) {
  let pending = "";
  let streamed = false;
  const take = (text: string) => {
    const at = text.indexOf('"timings"');
    if (at < 0) return;
    try {
      const timings = (JSON.parse(text) as { timings?: LlamaTimings }).timings;
      if (timings) callTimings(call, timings);
    } catch {
      // Partial or non-JSON line.
    }
  };
  return {
    push(chunk: Buffer) {
      pending += chunk.toString("utf8");
      if (!streamed && !pending.startsWith("data:")) {
        // Plain JSON response: wait for the end, but don't hoard a huge body.
        if (pending.length > 8_000_000) pending = "";
        return;
      }
      streamed = true;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.startsWith("data:")) take(line.slice(5).trim());
    },
    end() {
      if (!streamed) take(pending);
      else if (pending.startsWith("data:")) take(pending.slice(5).trim());
      pending = "";
    },
  };
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

type Message = { role?: string; content?: unknown };

/**
 * An agent keeps the reasoning level it was opened with, and each model family has its own
 * levels: an agent opened on Qwen3.6 sends "minimal", which Swift's chat template refuses
 * (« Unexpected reasoning effort minimal »: a 500 on every call, the agent retries forever).
 * Bring the level the agent sends to the nearest one the loaded model accepts.
 */
function fitReasoningEffort(json: Record<string, unknown>, allowed: string[] | null): void {
  if (!allowed || allowed.length === 0) return;
  const order = ["none", "off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const preferred = allowed.includes("medium") ? "medium" : allowed.includes("high") ? "high" : allowed[0];
  const nearest = (effort: string): string => {
    if (allowed.includes(effort)) return effort;
    const rank = order.indexOf(effort);
    // Unknown word ("auto"…): the model's default level.
    if (rank < 0) return preferred;
    return [...allowed].sort(
      (a, b) =>
        Math.abs(order.indexOf(a) - rank) - Math.abs(order.indexOf(b) - rank) ||
        Number(b === preferred) - Number(a === preferred),
    )[0];
  };
  const kwargs = json.chat_template_kwargs as { reasoning_effort?: unknown } | undefined;
  if (kwargs && typeof kwargs.reasoning_effort === "string") kwargs.reasoning_effort = nearest(kwargs.reasoning_effort);
  if (typeof json.reasoning_effort === "string") json.reasoning_effort = nearest(json.reasoning_effort);
}

/** Reasoning budget is enforced by llama.cpp per request; the message lets the model close its thinking cleanly. */
async function capReasoning(json: Record<string, unknown>, hooks: GatewayHooks, isStrata: boolean): Promise<void> {
  const kwargs = json.chat_template_kwargs as { reasoning_effort?: unknown } | undefined;
  const effort = kwargs?.reasoning_effort ?? json.reasoning_effort;
  const budget = await hooks.reasoningBudget(typeof effort === "string" ? effort : null);
  if (budget === null) return;
  json.reasoning_budget_tokens = budget;
  // Strata takes the same field and closes the thinking with words of its own.
  if (isStrata) return;
  json.reasoning_budget_message =
    "Time is up for thinking. Stop planning and act now: answer or call the next tool with what you have.";
  const tags = hooks.reasoningTags?.();
  if (tags) {
    json.reasoning_budget_start_tag = tags.start;
    json.reasoning_budget_end_tags = [tags.end];
  }
}

function rewrite(json: Record<string, unknown>, modelId: string): void {
  // One model is loaded at a time: whatever name the agent sends, serve it.
  if (typeof json.model === "string") json.model = modelId;

  const messages = json.messages;
  if (!Array.isArray(messages)) return;
  // Qwen templates reject system/developer messages after the first turn.
  // Fold them into the next user message as a reminder.
  const out: Message[] = [];
  let pending: string[] = [];
  messages.forEach((raw: Message, index: number) => {
    const msg = { ...raw };
    if (msg.role === "developer") msg.role = "system";
    if (msg.role === "system" && index > 0) {
      pending.push(textOf(msg.content));
      return;
    }
    if (pending.length > 0 && msg.role === "user") {
      const reminder = pending.map((text) => `<system-reminder>\n${text}\n</system-reminder>`).join("\n");
      msg.content = prependText(msg.content, reminder);
      pending = [];
    }
    out.push(msg);
  });
  if (pending.length > 0) {
    out.push({ role: "user", content: pending.map((text) => `<system-reminder>\n${text}\n</system-reminder>`).join("\n") });
  }
  // Standing advice, at the end of the system prompt (same text on every call: the engine's
  // prompt cache is untouched).
  const first = out[0];
  if (first?.role === "system") first.content = appendText(first.content, DOWNLOAD_ADVICE);
  json.messages = out;
}

/**
 * Local models fetch a "download" link with curl, get the site's web page instead of the
 * file, and go on as if they had it (seen: twenty 46 KB HTML pages saved as a game file).
 */
const DOWNLOAD_ADVICE =
  "<downloads>\n" +
  "After every download, check what you got before using it: its size and its first bytes or type. " +
  "A file of a few dozen KB that starts with <!doctype html> or <html is the site's web page, not the file.\n" +
  "When that happens, do not retry the same address with the shell. Use a browser tool if you have one " +
  "(open the page, find the real download link, click it), or look for a direct file address " +
  "(for GitHub: raw.githubusercontent.com or a release asset). " +
  "If neither works after two different attempts, stop and tell the user what blocks you.\n" +
  "</downloads>";

/** Sent in place of an image when the engine runs without its vision projector. */
const NO_VISION =
  "[Image non transmise : la vision de l'IA locale est désactivée dans ses réglages (onglet IA locale, " +
  "ou accélération DFlash, incompatible avec les images). Dis-le à l'utilisateur.]";

/**
 * Without --mmproj llama-server answers 500 to any image, and the agent stops. Vision can be
 * turned off after an agent started, which may then still send images: replace them with a
 * note the model can relay.
 */
function dropImages(json: Record<string, unknown>): void {
  if (!Array.isArray(json.messages)) return;
  for (const msg of json.messages as Message[]) {
    if (!Array.isArray(msg.content)) continue;
    let noted = false;
    msg.content = msg.content.flatMap((part: { type?: string }) => {
      if (part?.type !== "image_url" && part?.type !== "input_image") return [part];
      if (noted) return [];
      noted = true;
      return [{ type: "text", text: NO_VISION }];
    });
  }
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: { type?: string; text?: string }) => (part?.type === "text" ? (part.text ?? "") : ""))
      .join("\n");
  }
  return "";
}

function appendText(content: unknown, text: string): unknown {
  if (typeof content === "string") return `${content}\n\n${text}`;
  if (Array.isArray(content)) return [...content, { type: "text", text }];
  return text;
}

function prependText(content: unknown, text: string): unknown {
  if (typeof content === "string") return `${text}\n\n${content}`;
  if (Array.isArray(content)) return [{ type: "text", text }, ...content];
  return text;
}
