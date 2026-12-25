// Import this first: it gives the plugin a data folder of its own, with accents, spaces and
// an ampersand in its name, before any server module reads the environment.

import { afterAll, beforeAll, beforeEach, mock, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { GpuInfo } from "../shared/rpc";
import type { LocalSettings } from "../shared/settings";
import type { CatalogModel } from "../server/catalog";

const exec = promisify(execFile);
export const WINDOWS = process.platform === "win32";
export const HOME = join(mkdtempSync(join(tmpdir(), "ia-locale-test-")), "Données d'Élodie & Cie");
mkdirSync(HOME, { recursive: true });
process.env.CAPET_LOCAL_HOME = HOME;

export function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

export const ENGINE_PORT = await freePort();
export const GATEWAY_PORT = await freePort();

export function card(changes: Partial<GpuInfo> = {}): GpuInfo {
  return {
    vendor: "nvidia", index: 0, cards: 1, name: "NVIDIA GeForce RTX 5080 Laptop GPU",
    vramTotalMiB: 16303, vramUsedMiB: 600, vramFreeMiB: 15700, computeCap: 12, driverMajor: 591, deviceId: 0,
    ...changes,
  };
}

/** What the plugin sees of the PC. Tests change it as they go. */
export const pc = {
  gpu: card() as GpuInfo | null, streaming: null as string | null, gpuReads: 0, onGpuRead: null as (() => void) | null,
  /** Windows refuses to stop anything. */
  refuseKill: false,
  /** Windows refuses to list processes. */
  blind: false,
  /** Lists of processes asked for. */
  lists: 0,
  /** MiB of the card Windows counts for each process of ours. */
  held: 0,
  /** Memory Windows can still promise, when it is short. */
  vm: null as { limitMiB: number; usedMiB: number } | null,
};

// Nothing leaves this PC, whatever the code under test asks for.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const { hostname } = new URL(input instanceof Request ? input.url : String(input));
  if (hostname !== "127.0.0.1") throw new Error(`réseau interdit dans les tests : ${hostname}`);
  return realFetch(input, init);
}) as typeof fetch;
mock.module("../server/update", () => ({ latestRelease: async () => null }));

const sdk = { ...(await import("@getpaseo/plugin/server")) };
mock.module("@getpaseo/plugin/server", () => ({
  ...sdk,
  execCommand: async (...call: Parameters<typeof sdk.execCommand>) => {
    if (pc.refuseKill && call[0] === "taskkill.exe") throw new Error("Accès refusé");
    if (call[0] === "powershell.exe") {
      pc.lists++;
      if (pc.blind) throw new Error("PowerShell bloqué");
    }
    return sdk.execCommand(...call);
  },
  terminateProcess: async (...call: Parameters<typeof sdk.terminateProcess>) => {
    if (pc.refuseKill) throw new Error("Accès refusé");
    return sdk.terminateProcess(...call);
  },
}));
const realPaths = await import("../server/paths");
mock.module("../server/paths", () => ({ ...realPaths, ENGINE_PORT, GATEWAY_PORT }));
const realHardware = await import("../server/hardware");
mock.module("../server/hardware", () => ({
  ...realHardware,
  detectGpu: async () => {
    pc.gpuReads++;
    pc.onGpuRead?.();
    return pc.gpu;
  },
  processGpuMemory: async () => ({ dedicatedMiB: pc.held, sharedMiB: 0 }),
  detectStreamingApp: async () => pc.streaming,
  lastStreamingApp: () => pc.streaming,
  virtualMemory: async () => pc.vm,
  findOmp: async () => null,
  hasNpx: async () => false,
}));

export interface Orders {
  /** Refuse any context that needs more than this, as the engine does. */
  freeMiB?: number;
  /** Print this, then end with `exit`. */
  output?: string;
  exit?: number;
  neverLoads?: boolean;
  loadMs?: number;
  /** Serve this model instead of the one asked for. */
  model?: string;
  /** Answer without a key. */
  open?: boolean;
  version?: string;
  uvFails?: "python" | "sync";
  uvHangs?: "python" | "sync";
}

export const LOG = join(HOME, "fake.jsonl");
process.env.FAKE_LOG = LOG;

/** Every process started so far, whatever became of it. */
const started = new Set<number>();

export function order(orders: Orders): void {
  for (const { pid } of log()) started.add(pid);
  process.env.FAKE_ENGINE = JSON.stringify(orders);
  rmSync(LOG, { force: true });
}

export interface Entry {
  pid: number;
  at: number;
  role: string;
  args?: string[];
  ctx?: number;
  url?: string;
  auth?: string | null;
  body?: Record<string, any>;
  env?: Record<string, string>;
  profile?: string;
  cuda?: string | null;
}

export function log(role?: string): Entry[] {
  if (!existsSync(LOG)) return [];
  const all = readFileSync(LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Entry);
  return role ? all.filter((e) => e.role === role) : all;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Alive, and really from this test's folder: Windows soon gives a dead process's number to another program. */
function ours(pid: number): boolean {
  if (!alive(pid)) return false;
  const path = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').ExecutablePath`]).toString();
  return path.includes(basename(dirname(HOME)));
}

export async function until(done: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("attente dépassée");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The fake program, compiled once per test file. */
const fake = join(dirname(HOME), "fake.exe");
export async function fakeExe(): Promise<string> {
  if (!existsSync(fake)) {
    const source = join(dirname(fileURLToPath(import.meta.url)), "fake-engine.ts");
    await exec(process.execPath, ["build", "--compile", source, "--outfile", fake]);
  }
  return fake;
}

/** Give the fake program another name: a hard link, no copy. */
export async function place(...path: string[]): Promise<string> {
  const target = join(HOME, ...path);
  mkdirSync(dirname(target), { recursive: true });
  if (existsSync(target)) return target;
  try {
    linkSync(await fakeExe(), target);
  } catch {
    copyFileSync(await fakeExe(), target);
  }
  return target;
}

/** A Basalt that looks completely installed. */
export async function installFakeBasalt(): Promise<void> {
  const dir = "basalt-v0.11.0";
  await place("runtime", dir, "bin", "basalt.exe");
  await place("runtime", dir, ".venv", "Scripts", "python.exe");
  mkdirSync(join(HOME, "runtime", dir, "serve"), { recursive: true });
  for (const file of [["bin", "cublas64_13.dll"], ["bin", "cublasLt64_13.dll"], ["serve", "server.py"], ["uv.lock"], ["capet-ready.json"]]) {
    writeFileSync(join(HOME, "runtime", dir, ...file), "{}");
  }
}

/** A llama.cpp that looks installed for this card. */
export async function llamaFor(gpu: GpuInfo): Promise<void> {
  const { RUNTIME } = await import("../server/catalog");
  await place("runtime", `${RUNTIME.tag}-${RUNTIME.variantFor(gpu)}`, "llama-server.exe");
}

/** An empty file with a model's name: enough to count as downloaded. */
export function fakeModel(name: string, size = 0): void {
  const file = join(HOME, "models", name);
  writeFileSync(file, "");
  if (size) truncateSync(file, size);
}

/** Real processes, no graphics card: Basalt and llama-server through engine.ts. Windows only. */
export async function engineBench() {
  const { LocalSettingsSchema } = await import("../shared/settings");
  const basalt = await import("../server/basalt");
  const { findModel, RUNTIME } = await import("../server/catalog");
  const engine = await import("../server/engine");
  const pack = findModel("muse-glimmer-1.5-30b-basalt-16")!;
  const light = findModel("muse-glimmer-1.5-30b-basalt-16-obs")!;
  const llama = findModel("muse-glimmer-1.5-30b-16")!;
  let llamaExe = "";

  beforeAll(async () => {
    if (!WINDOWS) return;
    await installFakeBasalt();
    llamaExe = await place("runtime", `${RUNTIME.tag}-cuda-13.5`, "llama-server.exe");
    for (const m of [pack, llama]) for (const f of [m.main, m.mmproj, m.dflash]) if (f) fakeModel(f.localName);
  }, 60_000);

  beforeEach(async () => {
    Object.assign(pc, { gpu: card(), streaming: null, onGpuRead: null, refuseKill: false, blind: false, held: 0, vm: null });
    await engine.stop();
    await basalt.settleBasalt();
    basalt.forgetBasaltFailures();
    order({});
  });

  return {
    basalt, engine, pack, light, llama,
    on: test.skipIf(!WINDOWS),
    plan: (over: Partial<LocalSettings> = {}, model: CatalogModel = pack) =>
      engine.makePlan(model, basalt.isBasalt(model) ? basalt.basaltExe()! : llamaExe, "cuda-13.5", LocalSettingsSchema.parse({ modelId: model.id, ...over }), JSON.stringify(over), card(), pc.streaming),
    /** [context, reserve, drafts] of each start, in order. */
    tried: () => log("launcher").map(({ args }) => ["--max-context", "--vram-reserve-mib", "--spec"].map((name) => Number(args![args!.indexOf(name) + 1]))),
    running: () => log().filter((e) => ["launcher", "trampoline", "server", "engine", "llama"].includes(e.role) && ours(e.pid)),
    loaded: () => until(() => log("engine").length > 0),
    /** The plugin has written down every process of the tree. */
    treeNoted: () => until(() => JSON.parse(readFileSync(join(HOME, "state.json"), "utf8")).basaltTree?.length >= 4),
  };
}

/** The whole plugin (index.server.ts and its gateway) with a Paseo that only holds its settings. */
export async function pluginBench() {
  const { LocalSettingsSchema } = await import("../shared/settings");
  const bench = await engineBench();
  const gateway = `http://127.0.0.1:${GATEWAY_PORT}`;
  const settings = { values: LocalSettingsSchema.parse({ modelId: bench.pack.id }) };
  let close: () => unknown = () => {};
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  beforeAll(async () => {
    const contribute = (await import("../index.server")).default;
    const store = { read: async () => ({ status: "ready", values: settings.values, revision: "1" }), subscribe: () => () => {} };
    close = contribute({ registerSettings: () => store, handle: (rpc: { name: string }, run: never) => void handlers.set(rpc.name, run), before() {}, on() {} } as never) as () => unknown;
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  afterAll(async () => {
    await bench.engine.stop();
    await close();
  }, 20_000);
  return {
    ...bench, gateway, settings,
    rpc: async (name: string, input: unknown) => handlers.get(name)!(input, {}) as any,
    status: async () => (await fetch(`${gateway}/capet/status`)).json() as Promise<any>,
    ask: (body: object = {}, path = "/v1/chat/completions") =>
      fetch(gateway + path, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer cle-de-l-agent" },
        body: JSON.stringify({ model: bench.pack.id, stream: true, messages: [{ role: "user", content: "bonjour" }], ...body }),
      }),
  };
}

afterAll(async () => {
  order({});
  // Windows gives a dead process's number to another program: only what runs from this folder is ours.
  if (WINDOWS && [...started].some(alive)) {
    const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.Contains('${basename(dirname(HOME))}') } | ForEach-Object { $_.ProcessId }`]).catch(() => ({ stdout: "" }));
    for (const pid of stdout.split(/\s+/).filter(Boolean).map(Number)) if (alive(pid)) process.kill(pid, "SIGKILL");
  }
  for (let i = 0; i < 20 && existsSync(dirname(HOME)); i++) {
    try {
      rmSync(dirname(HOME), { recursive: true, force: true });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}, 20_000);
