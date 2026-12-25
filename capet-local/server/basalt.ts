// Basalt engine: launch, readiness, stop, fallback, and what the gateway does differently for
// it. engine.ts, index.server.ts and gateway.ts only call in here. Catalogue entries and
// eligibility: basalt-catalog.ts. Installation: basalt-install.ts.
//
// Processes on Windows: basalt.exe serve (launcher, the one we spawn) -> .venv python.exe ->
// python.exe (the server) -> basalt.exe --serve (the engine). The last one holds the VRAM; its
// image name is "basalt.exe", the same as the launcher's.
// Basalt ties them with kill-on-close job objects: the launcher's covers all its descendants
// (created suspended, so none escapes), the Python server has its own around the engine. A
// launcher or a server that dies takes the rest with it. Node ties the launcher to Paseo the
// same way, so a Paseo that dies takes everything too (checked with Node 24 and the real
// launcher). Not covered: a job Windows refused to assign, which Basalt ignores. So we stop
// the tree by ourselves, on every exit, and look for an orphan at the next start.

import { execCommand, terminateProcess } from "@getpaseo/plugin/server";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { get, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer } from "node:net";
import { join, sep } from "node:path";
import type { GpuInfo } from "../shared/rpc";
import type { LocalSettings } from "../shared/settings";
import { BASALT_AUTOMATIC, BASALT_STEPS, basaltEligible, DRAFTER_MIB, type BasaltStep } from "./basalt-catalog";
import { basaltDir, basaltExe, cleanPythonEnv } from "./basalt-install";
import type { CatalogModel, RuntimeVariant } from "./catalog";
import type { EnginePlan } from "./engine";
import { detectGpu } from "./hardware";
import { IS_WINDOWS, paths } from "./paths";
import type { LlamaTimings } from "./stats";

export function isBasalt(model: Pick<CatalogModel, "engine"> | null | undefined): boolean {
  return model?.engine === "basalt";
}

// --- catalogue -------------------------------------------------------------

/** Models in the order they are offered: Basalt's come last, or first once automatic. */
export function rankBasalt(models: CatalogModel[], automatic = BASALT_AUTOMATIC): CatalogModel[] {
  const own = models.filter(isBasalt);
  const others = models.filter((m) => !isBasalt(m));
  return automatic ? [...own, ...others] : [...others, ...own];
}

/** Whether a model may be recommended without being asked for. */
export function mayRecommend(model: CatalogModel, automatic = BASALT_AUTOMATIC): boolean {
  return automatic || !isBasalt(model);
}

// --- memory ----------------------------------------------------------------

/**
 * On the card besides the pack and the conversation, measured on an RTX 5080 Laptop (v0.11.0):
 * ~1180 MiB gone once the weights are in (CUDA context, kernels), and ~1217 of work buffers in
 * what the engine asks for (3121 MiB for 128K with 1024 in reserve, 2681 for 64K).
 */
const FIXED_MIB = 1180 + 1217;
const MAX_CONTEXT = 131072;
const MIN_CONTEXT = 32768;
/** Our sum came out up to ~230 MiB too high against the engine's: closer than this, let the engine decide. */
const DOUBT_MIB = 384;
/** Starts for one load, at most: each refusal takes about 10 s. */
const MAX_TRIES = 4;

/** Context that fits in a VRAM budget: an estimate, the engine decides when it loads. */
export function basaltEstimateCtx(model: CatalogModel, budgetMiB: number): number {
  const kvMiB = budgetMiB - (model.basalt?.cardMiB ?? 0) - FIXED_MIB;
  return Math.max(0, Math.min(MAX_CONTEXT, Math.floor(kvMiB / model.kvKiBPerToken) * 1024));
}

export function basaltMinBudgetMiB(model: CatalogModel): number {
  return Math.ceil((model.basalt?.cardMiB ?? 0) + FIXED_MIB + (MIN_CONTEXT * model.kvKiBPerToken) / 1024);
}

/** Free VRAM a step needs. */
function stepNeedsMiB(model: CatalogModel, step: BasaltStep): number {
  const card = (model.basalt?.cardMiB ?? 0) - (step.dflash ? 0 : DRAFTER_MIB);
  return card + FIXED_MIB + (step.ctx * model.kvKiBPerToken) / 1024 + step.reserveMiB;
}

/**
 * The ways to load `model` to try now, best first (BASALT_STEPS), without what the VRAM free
 * right now clearly can't hold. Never empty: the lightest step is always left for the engine
 * to judge. A context set by hand replaces the table's larger ones, and is tried first when
 * it is larger.
 */
export function basaltSteps(
  model: CatalogModel,
  o: { freeMiB: number | null; budgetMiB: number | null; ctx: number | null; streaming: boolean; dflash: boolean },
): BasaltStep[] {
  const { freeMiB: free, budgetMiB: budget } = o;
  const table = o.streaming ? BASALT_STEPS.streaming : BASALT_STEPS.alone;
  const asked = o.ctx === null ? null : Math.max(1024, o.ctx);
  const wanted = asked !== null && asked > table[0].ctx ? [{ ...table[0], ctx: asked }, ...table] : table;
  const steps = new Map<string, BasaltStep>();
  for (const step of wanted) {
    const mine = {
      ctx: Math.min(step.ctx, asked ?? step.ctx),
      dflash: step.dflash && o.dflash,
      // A VRAM budget: what it leaves of the free memory stays free.
      reserveMiB: budget !== null && free !== null ? Math.max(step.reserveMiB, free - budget) : step.reserveMiB,
    };
    steps.set(JSON.stringify(mine), mine);
  }
  const all = [...steps.values()];
  const fitting = free === null ? all : all.filter((step) => stepNeedsMiB(model, step) <= free + DOUBT_MIB);
  if (fitting.length === 0) return [all.reduce((a, b) => (stepNeedsMiB(model, b) < stepNeedsMiB(model, a) ? b : a))];
  // One too many: drop from the middle, the last step is the likeliest to load.
  return fitting.length > MAX_TRIES ? [...fitting.slice(0, MAX_TRIES - 1), fitting[fitting.length - 1]] : fitting;
}

// --- plan and launch -------------------------------------------------------

/** makePlan() for Basalt. Vision waits in RAM and the drafter is in the pack: nothing to weigh, no streamer mode. */
export function basaltPlan(
  model: CatalogModel,
  exe: string,
  variant: RuntimeVariant,
  settings: LocalSettings,
  revision: string,
): EnginePlan {
  return {
    model,
    exe,
    variant,
    speculative: settings.speculative === "none" ? "none" : "dflash",
    vision: settings.vision,
    visionOnCpu: false,
    streamer: false,
    ctx: settings.contextMode === "manual" ? settings.contextTokens : null,
    budgetMiB: settings.contextMode === "budget" && settings.vramBudgetGb > 0 ? Math.round(settings.vramBudgetGb * 1024) : null,
    revision,
    temperature: settings.temperature ?? model.sampling.temp,
    amdLinux: false,
  };
}

export function basaltArgs(
  plan: Pick<EnginePlan, "model" | "vision">,
  o: BasaltStep & { modelFile: string; keyFile: string; port: number; gpuIndex: number },
): string[] {
  return [
    "serve",
    "--model", o.modelFile,
    "--alias", plan.model.id,
    "--host", "127.0.0.1",
    "--port", String(o.port),
    // The key stays out of the process list and of our log.
    "--api-key-file", o.keyFile,
    // One card, numbered as nvidia-smi does.
    "--gpu", String(o.gpuIndex),
    "--kv", "int8",
    "--max-context", String(o.ctx),
    "--spec", o.dflash ? "16" : "0",
    "--vision", plan.vision ? "dynamic" : "off",
    "--vram-reserve-mib", String(o.reserveMiB),
    // 503 until the weights are in: a port that answers is not a model that is ready.
    "--health-loading", "503",
    // llama.cpp shortens max_tokens to the room left; Basalt answers 400 without this.
    "--fit-max-tokens",
    // Images only as data: URLs. A local caller could otherwise name any file of the PC, or a web address.
    "--image-remote-only",
    "--totals-file", "none",
  ];
}

/** Where Basalt believes the user's profile is: it writes <profile>/.cache/basalt/<id>/engine.log. */
export function basaltHome(): string {
  return join(paths.logs, "basalt");
}

export function basaltEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = cleanPythonEnv(base);
  for (const name of Object.keys(env)) {
    // --gpu counts within CUDA_VISIBLE_DEVICES when that is set: leave the numbering to nvidia-smi.
    if (/^(CUDA_VISIBLE_DEVICES|BASALT_.*|USERPROFILE)$/i.test(name)) delete env[name];
  }
  return { ...env, CUDA_DEVICE_ORDER: "PCI_BUS_ID", PYTHONNOUSERSITE: "1", PYTHONUTF8: "1", USERPROFILE: basaltHome() };
}

/** What engine.ts needs to launch Basalt in place of llama-server. */
export interface BasaltLaunch {
  args: string[];
  env: NodeJS.ProcessEnv;
  /** The end of what the engine printed. */
  output: string;
  /** Follow this process: stopping it means its whole tree, and its VRAM given back. */
  started(proc: ChildProcess): void;
  /** Resolves with the context really served. */
  ready(proc: ChildProcess, timeoutMs: number): Promise<number>;
}

export class PortBusyError extends Error {}

/** Whether something already answers or listens on this local port. */
export async function portBusy(port: number): Promise<boolean> {
  const answers = await new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const end = (busy: boolean) => {
      socket.destroy();
      resolve(busy);
    };
    socket.setTimeout(1000, () => end(false));
    socket.once("connect", () => end(true));
    socket.once("error", () => end(false));
  });
  if (answers) return true;
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(true));
    probe.listen({ host: "127.0.0.1", port, exclusive: true }, () => probe.close(() => resolve(false)));
  });
}

const portMessage = (port: number) =>
  `Le port ${port}, dont le moteur a besoin, est déjà utilisé par un autre programme. Ferme ce programme (ou redémarre le PC), puis recharge le modèle.`;

interface Health {
  service?: string;
  model?: string;
  loaded?: boolean;
  loading?: boolean;
  max_context?: number;
}

function gone(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

/**
 * Ready: /health says this very model is loaded, a call with our key is served, and one
 * without it is refused. Returns the context the engine really holds.
 */
export async function waitBasaltReady(
  proc: ChildProcess,
  o: { port: number; key: string; modelId: string; timeoutMs: number; pollMs?: number },
): Promise<number> {
  const url = `http://127.0.0.1:${o.port}`;
  const deadline = Date.now() + o.timeoutMs;
  const ask = async (path: string, headers: Record<string, string> = {}) => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 5000);
    try {
      const res = await fetch(url + path, { headers, signal: abort.signal });
      return { ok: res.ok, body: (await res.json()) as unknown };
    } finally {
      clearTimeout(timer);
    }
  };
  while (Date.now() < deadline) {
    if (gone(proc)) throw new Error(`Basalt s'est arrêté (code ${proc.exitCode ?? proc.signalCode})`);
    let health: Health | null = null;
    let up = false;
    try {
      const res = await ask("/health");
      up = res.ok;
      health = res.body as Health;
    } catch {
      // Not listening yet.
    }
    if (health && health.service !== "basalt") throw new PortBusyError(portMessage(o.port));
    if (up && health?.loaded === true && health.loading !== true && health.model === o.modelId) {
      const served = await ask("/v1/models", { authorization: `Bearer ${o.key}` }).catch(() => null);
      const list = served?.ok ? (served.body as { data?: { id?: string }[] } | null) : null;
      if (list?.data?.some((m) => m.id === o.modelId)) {
        const open = await ask("/v1/models").catch(() => null);
        if (open?.ok) throw new Error("Basalt répond sans demander sa clé : il n'est pas utilisé.");
        if (health.max_context && open) return health.max_context;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, o.pollMs ?? 500));
  }
  throw new Error("Basalt met trop de temps à charger le modèle");
}

// --- failures --------------------------------------------------------------

export type BasaltFailure = "context" | "memory" | "cublas" | "python" | "driver" | "timeout" | "crash";

/** The engine's refusal: "--max-context 131072 needs 3121 MiB, 1983 MiB available; lower --max-context". */
export function contextRefused(output: string): boolean {
  return /--max-context \d+ needs \d+ MiB, \d+ MiB available/.test(output);
}

/**
 * The engine itself exits with 78 when its settings don't fit, but the launcher then ends
 * with 1 (seen on the card): the text tells, the code only confirms.
 */
export function basaltFailure(output: string, code: number | null, error = ""): BasaltFailure {
  if (contextRefused(output) || code === 78) return "context";
  if (/out of memory|cannot allocate|not enough (VRAM|memory)|does not fit/i.test(output)) return "memory";
  // 0xC0000135: a DLL is missing.
  if (/cuBLAS 13 did not load|cublas(Lt)?64_13/i.test(output) || code === 3221225781) return "cublas";
  if (/uv sync|No module named|the Python environment of/i.test(output)) return "python";
  if (/error: .*\bdriver\b/i.test(output)) return "driver";
  if (/trop de temps/.test(error)) return "timeout";
  return "crash";
}

const REASONS: Record<BasaltFailure, string> = {
  context: "Basalt n'a pas assez de mémoire libre sur la carte pour ce modèle, même avec un contexte réduit.",
  memory: "Basalt a manqué de mémoire en chargeant ce modèle.",
  cublas: "Basalt n'a pas pu ouvrir cuBLAS, la bibliothèque de calcul NVIDIA installée avec lui.",
  python: "L'environnement Python de Basalt est incomplet.",
  driver: "Basalt refuse le pilote NVIDIA de ce PC : le mettre à jour peut régler le problème.",
  timeout: "Basalt a mis trop de temps à charger le modèle.",
  crash: "Basalt s'est arrêté de façon inattendue.",
};

/** Failures since Paseo started, by model; "*" for what would stop every pack. Never retried by itself before the next start. */
const failures = new Map<string, string>();

export function noteBasaltFailure(modelId: string, kind: BasaltFailure): string {
  const reason = REASONS[kind];
  failures.set(kind === "cublas" || kind === "python" || kind === "driver" ? "*" : modelId, reason);
  return reason;
}

export function basaltFailed(modelId: string): string | null {
  return failures.get(modelId) ?? failures.get("*") ?? null;
}

export function forgetBasaltFailures(): void {
  failures.clear();
}

/** llama.cpp models that stand in for a Basalt one, best first. */
const STAND_INS = ["muse-glimmer-1.5-30b-24", "muse-glimmer-1.5-30b-16"];

/**
 * The model that will really serve when `model` is asked for: itself, or, when Basalt can't,
 * the llama.cpp Muse Glimmer already on this PC, with the reason. Throws, with what to
 * download, when there is none. Any other model comes back untouched.
 */
export function servingModel(
  model: CatalogModel,
  o: { card: GpuInfo | null; exe: string | null; models: CatalogModel[]; usable(m: CatalogModel): boolean; eligible?: boolean },
): { model: CatalogModel; notice?: string } {
  if (!isBasalt(model)) return { model };
  const failed = basaltFailed(model.id);
  const why = !(o.eligible ?? basaltEligible(o.card))
    ? "Le moteur Basalt demande Windows, une carte NVIDIA RTX 50 (Blackwell) et un pilote 580 ou plus récent."
    : (failed ?? (o.exe ? null : "Le moteur Basalt n'est pas installé."));
  if (!why) return { model };
  const vramGb = o.card ? Math.round(o.card.vramTotalMiB / 1024) : 0;
  const fitting = STAND_INS.map((id) => o.models.find((m) => m.id === id)).filter((m): m is CatalogModel => !!m && vramGb >= m.minVramGb);
  const again = failed ? " Basalt sera réessayé au prochain démarrage de Paseo." : o.exe ? "" : " Pour l'installer : « Moteur d'IA », dans IA locale.";
  const standIn = fitting.find(o.usable);
  if (standIn) return { model: standIn, notice: `${why} « ${standIn.label} » (llama.cpp) sert à la place.${again}` };
  const wanted = fitting[0];
  throw new Error(
    `${why} ${wanted ? `Installe « ${wanted.label} » et le moteur llama.cpp dans IA locale : ils prendront le relais.` : "Choisis un autre modèle dans IA locale."}${again}`,
  );
}

// --- loading ---------------------------------------------------------------

export interface BasaltLoad {
  plan: EnginePlan;
  gpu: GpuInfo | null;
  freeMiB: number | null;
  streamingApp: string | null;
  port: number;
  key: string;
  modelFile: string;
  status: { notice: string | null; error: string | null; state: string; speculative: string | null };
  /** One start, from spawn to ready (engine.ts, launch()). */
  launch(basalt: BasaltLaunch): Promise<"ok" | "memory" | "error">;
  superseded(): boolean;
  /** Exit code of the last launcher, when it ended by itself. */
  exitCode(): number | null;
}

/** What the user should know about the way the model was loaded, or null. */
export function stepNotice(plan: Pick<EnginePlan, "model" | "speculative" | "ctx">, step: BasaltStep, streamingApp: string | null): string | null {
  const said: string[] = [];
  if (!step.dflash && plan.speculative !== "none") said.push("le décodeur DFlash-2 est coupé (réponses 2 à 3 fois plus lentes)");
  if (step.ctx < (plan.ctx ?? 65536)) said.push(`contexte de ${Math.round(step.ctx / 1024)}K`);
  if (streamingApp) return `${[`${streamingApp} détecté : ${(step.reserveMiB / 1024).toFixed(1).replace(".", ",")} Gio de VRAM laissés libres`, ...said].join(", ")}.`;
  return said.length > 0 ? `Mémoire de la carte juste : ${said.join(", ")}.` : null;
}

/**
 * Load a Basalt plan: one start per step (basaltSteps), as long as only memory is lacking.
 * Fails with a message for the user, after everything Basalt started is gone and its VRAM is
 * back.
 */
export async function loadBasalt(l: BasaltLoad): Promise<void> {
  const { plan, status } = l;
  const fail = (message: string): never => {
    status.state = "error";
    status.error = message;
    throw new Error(message);
  };
  if (!l.gpu || l.gpu.index < 0) return fail("Aucune carte NVIDIA détectée pour Basalt.");
  // Never stop that program, nor take it for our engine. Not a Basalt failure either.
  if (await portBusy(l.port)) return fail(portMessage(l.port));
  try {
    // Loads append to engine.log for ever: keep the last session's only.
    rmSync(join(basaltHome(), ".cache"), { recursive: true, force: true });
  } catch {
    // Only disk space.
  }
  const steps = basaltSteps(plan.model, {
    freeMiB: l.freeMiB,
    budgetMiB: plan.budgetMiB,
    ctx: plan.ctx,
    streaming: !!l.streamingApp,
    dflash: plan.speculative !== "none",
  });
  const keyFile = join(paths.base, "basalt-key.txt");
  let kind: BasaltFailure = "crash";
  /** Stopped on request while it loaded: neither a failure to remember, nor a reason to load llama.cpp. */
  let stoppedOnRequest = false;
  for (const step of steps) {
    status.state = "starting";
    status.error = null;
    const basalt: BasaltLaunch = {
      args: basaltArgs(plan, { ...step, modelFile: l.modelFile, keyFile, port: l.port, gpuIndex: l.gpu.index }),
      env: basaltEnv(),
      output: "",
      started: (proc) => trackBasalt(proc, l.freeMiB),
      ready: async (proc, timeoutMs) => {
        const served = await waitBasaltReady(proc, { port: l.port, key: l.key, modelId: plan.model.id, timeoutMs }).catch((error) => {
          stoppedOnRequest = tracked?.proc === proc && tracked.asked;
          throw error;
        });
        void rememberTree(proc);
        return served;
      },
    };
    let outcome: "ok" | "memory" | "error";
    try {
      writeFileSync(keyFile, `${l.key}\n`, { mode: 0o600 });
      outcome = await l.launch(basalt);
    } finally {
      // Read once, at start.
      rmSync(keyFile, { force: true });
    }
    if (l.superseded()) return;
    if (outcome === "ok") {
      status.notice = stepNotice(plan, step, l.streamingApp) ?? status.notice;
      if (!step.dflash) status.speculative = "none";
      return;
    }
    await settleBasalt();
    if (l.superseded()) return;
    if (stoppedOnRequest) {
      status.state = "stopped";
      status.error = null;
      throw new Error("Chargement de Basalt arrêté.");
    }
    if (status.error === portMessage(l.port)) return fail(status.error);
    kind = basaltFailure(basalt.output, l.exitCode(), status.error ?? "");
    if (kind !== "context" && kind !== "memory") break;
  }
  const reason = noteBasaltFailure(plan.model.id, kind);
  fail(l.streamingApp && (kind === "context" || kind === "memory") ? `${reason} ${l.streamingApp} est ouvert : de la VRAM lui est réservée.` : reason);
}

// --- processes -------------------------------------------------------------

interface Tracked {
  proc: ChildProcess;
  /** Free VRAM before the launch. */
  baselineMiB: number | null;
  tree: Set<number>;
  /** Somebody asked for the stop: it did not end by itself. */
  asked: boolean;
  stopping: Promise<void> | null;
}

let tracked: Tracked | null = null;

export function trackBasalt(proc: ChildProcess, baselineMiB: number | null): void {
  const mine: Tracked = { proc, baselineMiB, tree: new Set(proc.pid ? [proc.pid] : []), asked: false, stopping: null };
  tracked = mine;
  // The launcher ended by itself: nothing of its tree may keep the VRAM.
  proc.once("exit", () => void takeDown(mine));
}

export function isBasaltProcess(proc: ChildProcess): boolean {
  return tracked?.proc === proc;
}

/** Processes running from the engine's folder (its Python lives there too), as [pid, parent]. */
async function processesIn(dir: string): Promise<[number, number][]> {
  if (!IS_WINDOWS) return [];
  try {
    // Through a junction, Windows gives some of them the link's path and Python the real one.
    // The folders go through the environment: no quoting, whatever their names hold.
    const dirs = [...new Set([dir, realpathSync.native(dir)])].map((d) => d + sep).join("|");
    const { stdout } = await execCommand(
      "powershell.exe",
      [
        "-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_Process | Where-Object { $path = $_.ExecutablePath; $path -and ($env:CAPET_BASALT_DIRS.Split('|') | Where-Object { $path.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }) } | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }",
      ],
      { timeout: 15_000, env: { ...process.env, CAPET_BASALT_DIRS: dirs } },
    );
    return stdout.trim().split(/\r?\n/).map((line) => line.split(" ").map(Number) as [number, number]).filter(([pid]) => pid > 0);
  } catch {
    return [];
  }
}

/** Every Basalt process running from our copy, ours or not. */
export const basaltProcesses = () => processesIn(basaltDir());

/** Those of `rows` that are, or descend from, one of `roots`. Nothing else is ever ours to stop. */
export function treeOf(rows: [number, number][], roots: Iterable<number>): number[] {
  const known = new Set(roots);
  const found = new Set<number>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, parent] of rows) {
      if (found.has(pid) || !(known.has(pid) || known.has(parent))) continue;
      found.add(pid);
      known.add(pid);
      grew = true;
    }
  }
  return [...found];
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

/** Stop these processes and the ones they started, and wait until they are gone. */
async function killTree(roots: Iterable<number>, dir: string): Promise<void> {
  const known = new Set(roots);
  let pids = treeOf(await processesIn(dir), known);
  for (let round = 0; round < 2 && pids.length > 0; round++) {
    await execCommand("taskkill.exe", ["/T", "/F", ...pids.flatMap((pid) => ["/PID", String(pid)])], { timeout: 10_000 }).catch(() => {});
    if (await until(() => !pids.some(alive), 4000)) break;
    for (const pid of pids) known.add(pid);
    // Still in our folder, so still ours: a number Windows gave to another program is not.
    pids = treeOf(await processesIn(dir), known);
  }
}

/** Note the whole tree once it is up: a server whose launcher died can still be told from the rest. */
async function rememberTree(proc: ChildProcess): Promise<void> {
  const mine = tracked;
  if (!mine || mine.proc !== proc || !proc.pid) return;
  for (const pid of treeOf(await processesIn(basaltDir()), [proc.pid])) mine.tree.add(pid);
  if (tracked !== mine || mine.stopping || gone(proc)) return;
  try {
    writeFileSync(paths.state, JSON.stringify({ enginePid: proc.pid, basaltTree: [...mine.tree] }));
  } catch {
    // killBasaltOrphan still has the launcher's number.
  }
}

/** Stop Basalt: every process of its tree gone, then its VRAM back. Asked twice, waits for the same stop. */
export function stopBasalt(proc: ChildProcess): Promise<void> {
  const mine = tracked;
  if (!mine || mine.proc !== proc) return terminateProcess(proc);
  mine.asked = true;
  return takeDown(mine);
}

function takeDown(mine: Tracked): Promise<void> {
  const { proc } = mine;
  mine.stopping ??= (async () => {
    await killTree(mine.tree, basaltDir());
    // Nothing found that way (PowerShell blocked): the SDK stops the tree from its root.
    if (!gone(proc)) {
      await terminateProcess(proc).catch(() => {});
      if (!(await until(() => gone(proc), 5000))) proc.kill("SIGKILL");
    }
    await vramBack(mine.baselineMiB);
  })();
  return mine.stopping;
}

/** Wait for the last Basalt, if any, to be entirely gone. Another engine must not load before. */
export async function settleBasalt(): Promise<void> {
  const mine = tracked;
  if (!mine) return;
  await stopBasalt(mine.proc);
  if (tracked === mine) tracked = null;
}

/** The driver frees the memory a moment after the process: back to what was free before, or no longer moving. */
async function vramBack(baselineMiB: number | null): Promise<void> {
  if (baselineMiB === null) return;
  let last = -1;
  let still = 0;
  for (let i = 0; i < 16 && still < 3; i++) {
    const free = (await detectGpu())?.vramFreeMiB;
    if (free === undefined || free >= baselineMiB - 512) return;
    still = Math.abs(free - last) <= 32 ? still + 1 : 0;
    last = free;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Basalt left behind by a plugin that died: only the processes it recorded, and only those of our engine folder. */
export async function killBasaltOrphan(): Promise<void> {
  if (!existsSync(basaltDir()) || !existsSync(paths.state)) return;
  try {
    const state = JSON.parse(readFileSync(paths.state, "utf8")) as { enginePid?: number; basaltTree?: number[] };
    const roots = [state.enginePid, ...(state.basaltTree ?? [])].filter((pid): pid is number => Number.isSafeInteger(pid));
    if (roots.length > 0) await killTree(roots, basaltDir());
  } catch {
    // Unreadable: nothing recorded.
  }
}

// --- gateway ---------------------------------------------------------------

/**
 * What agents may reach on Basalt through the gateway, which adds the engine's key. A list, not
 * a "/v1/" prefix: /v1/unload, /v1/vram, /v1/trace and /v1/cache/clear are controls too.
 */
const ROUTES = new Set([
  "GET /v1/models",
  "POST /v1/chat/completions",
  "POST /v1/completions",
  "POST /v1/responses",
  "POST /v1/messages",
  "POST /v1/messages/count_tokens",
]);

export function basaltRoute(method: string | undefined, url: string | undefined): boolean {
  return ROUTES.has(`${method ?? "GET"} ${(url ?? "").split("?")[0]}`);
}

/**
 * Forward a Basalt answer. Two differences with llama-server:
 * - its `timings` only come with the last chunk, so the running count is read from /slots
 *   (`onTimings`, the live tok/s counter);
 * - it closes the connection at the end of a stream, so an engine that dies half-way looks
 *   like a finished answer: a chat stream without its [DONE] ends with an error instead.
 *   Never replayed: the agent may have acted on the first half.
 * Returns what to call when the connection to the engine breaks.
 */
export function pipeBasalt(
  upstream: IncomingMessage,
  res: ServerResponse,
  o: { chatStream: boolean; port: number; key: string; onTimings: ((t: LlamaTimings) => void) | null },
): () => void {
  const watch = o.chatStream && upstream.statusCode === 200;
  let tail = "";
  let finished = false;
  let ended = false;
  const poll = watch && o.onTimings ? setInterval(() => void readSlot(), 500) : null;
  let asking = false;
  async function readSlot(): Promise<void> {
    if (asking) return;
    asking = true;
    const t = await slotTimings(o.port, o.key);
    asking = false;
    // The last chunk's own figures are exact: nothing after them.
    if (t && !finished && !ended) o.onTimings?.(t);
  }
  upstream.on("data", (chunk: Buffer) => {
    if (!watch) return;
    const text = tail + chunk.toString("latin1");
    if (text.includes('"timings"')) finished = true;
    if (/(^|\n)data: ?\[DONE\]/.test(text)) tail = "[DONE]";
    else if (tail !== "[DONE]") tail = text.slice(-32);
  });
  const end = () => {
    if (ended) return;
    ended = true;
    if (poll) clearInterval(poll);
    if (res.writableEnded || res.destroyed) return;
    const cut = watch ? tail !== "[DONE]" : !upstream.complete;
    if (!cut) return void res.end();
    if (!watch) return void res.destroy();
    const message = "IA locale : le moteur s'est arrêté pendant la réponse. Relance ta demande.";
    res.end(`\n\ndata: ${JSON.stringify({ error: { type: "server_error", message } })}\n\n`);
  };
  upstream.on("end", end);
  upstream.on("error", end);
  upstream.on("close", end);
  res.on("close", () => {
    ended = true;
    if (poll) clearInterval(poll);
  });
  upstream.pipe(res, { end: false });
  return end;
}

interface SlotRow {
  is_processing?: boolean;
  state?: string;
  generated?: number;
  tok_s?: number;
  drafts_offered?: number | null;
  drafts_accepted?: number | null;
}

/** The running request's figures, in llama.cpp's words. One request runs at a time. */
export function slotToTimings(rows: unknown): LlamaTimings | null {
  const row = Array.isArray(rows) ? (rows as SlotRow[]).find((r) => r?.is_processing && r.state === "decoding") : null;
  if (!row?.generated || !row.tok_s) return null;
  return {
    predicted_n: row.generated,
    predicted_ms: (row.generated / row.tok_s) * 1000,
    predicted_per_second: row.tok_s,
    ...(row.drafts_offered ? { draft_n: row.drafts_offered, draft_n_accepted: row.drafts_accepted ?? 0 } : {}),
  };
}

function slotTimings(port: number, key: string): Promise<LlamaTimings | null> {
  return new Promise((resolve) => {
    const req = get({ host: "127.0.0.1", port, path: "/slots", headers: { authorization: `Bearer ${key}` }, timeout: 2000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (text: string) => (body += text));
      res.on("error", () => resolve(null));
      res.on("end", () => {
        try {
          resolve(slotToTimings(JSON.parse(body)));
        } catch {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

export { basaltExe };
