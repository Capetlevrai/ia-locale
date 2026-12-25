// One program that plays every executable these tests need, told apart by its file name. It
// never touches a graphics card. Compiled by helpers.ts, so that the processes are real ones,
// with the shape Basalt gives them: launcher -> python -> python -> basalt.exe --serve.
// Unlike Basalt nothing ties them together (`detached`): what stops is stopped by our own code.
//
// Orders come through FAKE_ENGINE (JSON, see Orders in helpers.ts); every start and request is
// appended to the FAKE_LOG file.

import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync, readFileSync, copyFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";

let generated = 0;
/** Basalt's engine, as its server sees it. */
let engine: ChildProcess | null = null;
const args = process.argv.slice(2);
const self = basename(process.execPath).toLowerCase();
const orders = JSON.parse(process.env.FAKE_ENGINE ?? "{}") as Record<string, any>;
const note = (entry: Record<string, unknown>) => {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ pid: process.pid, at: Date.now(), ...entry })}\n`);
};
const after = (name: string) => args[args.indexOf(name) + 1];
const forever = () => setInterval(() => {}, 1000);

function child(exe: string, childArgs: string[]) {
  const proc = spawn(exe, childArgs, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: true });
  proc.stdout.pipe(process.stdout);
  proc.stderr.pipe(process.stderr);
  proc.on("close", (code) => process.exit(code ?? 1));
  return proc;
}

if (self === "uv.exe") {
  note({ role: "uv", args, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(UV_|PYTHON|VIRTUAL_ENV)/i.test(k))) });
  mkdirSync(process.env.UV_CACHE_DIR!, { recursive: true });
  writeFileSync(join(process.env.UV_CACHE_DIR!, "wheel"), "x");
  if (args[0] === orders.uvFails) {
    console.error("error: Failed to fetch: connection reset");
    process.exit(2);
  }
  if (args[0] === orders.uvHangs) forever();
  else if (args[0] === "sync") {
    const python = join(process.env.UV_PROJECT_ENVIRONMENT!, "Scripts", "python.exe");
    mkdirSync(dirname(python), { recursive: true });
    copyFileSync(process.execPath, python);
  }
} else if (self === "python.exe" && args[0] === "-c") {
  note({ role: "python-check" });
} else if (self === "basalt.exe" && args[0] === "--version") {
  console.log(orders.version ?? "v0.11.0 (fake)");
} else if (self === "basalt.exe" && args[0] === "serve") {
  note({ role: "launcher", args, profile: process.env.USERPROFILE, cuda: process.env.CUDA_VISIBLE_DEVICES ?? null });
  child(join(dirname(dirname(process.execPath)), ".venv", "Scripts", "python.exe"), ["trampoline", ...args.slice(1)]);
} else if (self === "python.exe" && args[0] === "trampoline") {
  note({ role: "trampoline" });
  child(process.execPath, ["server", ...args.slice(1)]);
} else if (self === "python.exe" && args[0] === "server") {
  basaltServer();
} else if (self === "basalt.exe" && args[0] === "--serve") {
  note({ role: "engine" });
  forever();
} else if (self === "llama-server.exe") {
  note({ role: "llama", args });
  listen((req, res, body) => {
    if (req.url === "/health") return json(res, 200, { status: "ok" });
    if (req.url === "/props") return json(res, 200, { default_generation_settings: { n_ctx: 65536 } });
    chat(req, res, body, "llama");
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify(body));
}

function listen(answer: (req: IncomingMessage, res: ServerResponse, body: string) => void): void {
  createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => answer(req, res, body));
  }).listen(Number(after("--port")), "127.0.0.1");
}


function startEngine(): void {
  const proc = spawn(join(dirname(dirname(dirname(process.execPath))), "bin", "basalt.exe"), ["--serve"], { stdio: "ignore", windowsHide: true, detached: true });
  proc.on("exit", () => {
    if (engine === proc) engine = null;
  });
  engine = proc;
}

const event = (name: string, body: object) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...body })}\n\n`;
const DIED = "the engine ended; the next request restarts it";
/** What each API writes for a piece of text, a normal end, and an error (basalt: serve/handler*.py). */
const WIRE: Record<string, { text: string; end: string; error: string }> = {
  "/v1/messages": {
    text: event("content_block_delta", { delta: { text: "é " } }),
    end: event("message_stop", {}),
    error: event("error", { error: { type: "api_error", message: DIED } }),
  },
  "/v1/responses": {
    text: event("response.output_text.delta", { delta: "é " }),
    end: event("response.completed", { response: {} }),
    error: event("response.failed", { response: { error: { message: DIED } } }),
  },
  // Its server only closes the connection there.
  "/v1/completions": { text: `data: ${JSON.stringify({ choices: [{ text: "é " }] })}\n\n`, end: "data: [DONE]\n\n", error: "" },
};
const CHAT = {
  text: `data: ${JSON.stringify({ choices: [{ delta: { content: "é " } }] })}\n\n`,
  end: `data: ${JSON.stringify({ choices: [], timings: { predicted_n: 101, predicted_ms: 1000, predicted_per_second: 101 } })}\n\ndata: [DONE]\n\n`,
  error: `data: ${JSON.stringify({ error: { type: "server_error", message: DIED } })}\n\ndata: [DONE]\n\n`,
};

/**
 * A streamed answer of about a second, the way each engine writes it. Half-way, on these words:
 * "meurs", the whole server dies; "casse", only the engine does; "coupe", the connection
 * closes; "tronque", it closes inside the very last event; "refuse", an error that has nothing to do with the engine's health.
 */
function chat(req: IncomingMessage, res: ServerResponse, body: string, name: string): void {
  note({ role: `${name}-request`, url: req.url, auth: req.headers.authorization ?? null, body: JSON.parse(body || "{}") });
  const says = (word: string) => name === "basalt" && body.includes(word);
  if (JSON.parse(body || "{}").stream !== true) {
    if (!says("casse")) return json(res, 200, { engine: name, choices: [{ message: { content: "ok" } }] });
    engine!.on("exit", () => json(res, 503, { error: { type: "server_error", message: DIED } }));
    return void engine!.kill("SIGKILL");
  }
  const wire = WIRE[req.url!.split("?")[0]] ?? CHAT;
  // HTTP/1.0, as Basalt: no length, the end of the answer is the end of the connection.
  if (name === "basalt") res.useChunkedEncodingByDefault = false;
  res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
  generated = 1;
  const stop = (last: string) => {
    clearInterval(timer);
    generated = 0;
    res.end(last);
  };
  const timer = setInterval(() => {
    generated += 10;
    res.write(wire.text);
    if (generated > 50) {
      if (says("meurs")) process.exit(3);
      if (says("coupe")) return stop("");
      if (says("tronque")) return stop(wire.end.trimEnd().slice(0, -4));
      if (says("refuse")) return stop(wire.error);
      if (says("casse")) {
        clearInterval(timer);
        engine!.on("exit", () => stop(wire.error));
        return void engine!.kill("SIGKILL");
      }
    }
    if (generated > 100) stop(wire.end);
  }, 120);
}

function basaltServer(): void {
  const ctx = Number(after("--max-context"));
  const model = after("--alias");
  const key = readFileSync(after("--api-key-file"), "utf8").trim();
  note({ role: "server", ctx });
  if (orders.output) console.error(orders.output);
  if (orders.exit !== undefined) process.exit(orders.exit);
  // The engine's own refusal, word for word.
  if (orders.freeMiB !== undefined) {
    const needs = 1217 + Math.round((ctx / 1024) * 6.9) + Number(after("--vram-reserve-mib"));
    const free = orders.freeMiB + (after("--spec") === "0" ? 1782 : 0);
    if (needs > free) {
      console.error(`[engine] muse did not load: --max-context ${ctx} needs ${needs} MiB, ${free} MiB available; lower --max-context`);
      process.exit(1);
    }
  }
  startEngine();
  const readyAt = Date.now() + (orders.loadMs ?? 300);
  listen((req, res, body) => {
    const loaded = !orders.neverLoads && Date.now() > readyAt && engine !== null;
    const path = req.url!.split("?")[0];
    if (path === "/health") {
      return json(res, loaded ? 200 : 503, { status: loaded ? "ok" : "loading", service: "basalt", model: orders.model ?? model, loaded, loading: !loaded, max_context: ctx });
    }
    if (!orders.open && req.headers.authorization !== `Bearer ${key}`) return json(res, 401, { error: { type: "authentication_error", message: "missing or wrong API key" } });
    if (path === "/v1/models") return json(res, 200, { object: "list", data: [{ id: orders.model ?? model }] });
    if (path === "/slots") return json(res, 200, [{ id: 0, is_processing: generated > 0, state: generated > 0 ? "decoding" : "idle", generated, tok_s: generated ? 87.5 : 0, drafts_offered: null, drafts_accepted: null }]);
    if (["/v1/chat/completions", "/v1/completions", "/v1/messages", "/v1/responses"].includes(path)) {
      // Another engine at the next request: what makes its death so easy to miss.
      if (!engine) startEngine();
      return chat(req, res, body, "basalt");
    }
    note({ role: "basalt-other", url: req.url, method: req.method });
    json(res, 200, { reached: req.url });
  });
}

