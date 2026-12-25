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
// The other way round, an engine that dies alone takes nothing with it: watchEngine().

import { execCommand, terminateProcess } from "@getpaseo/plugin/server";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { get, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer } from "node:net";
import { join, sep } from "node:path";
import { Transform } from "node:stream";
import type { GpuInfo } from "../shared/rpc";
import { streamerModeOf, type LocalSettings } from "../shared/settings";
import { streamerWanted } from "../shared/streamer";
import { BASALT_STEPS, basaltEligible, DRAFTER_MIB, type BasaltStep } from "./basalt-catalog";
import { basaltDir, basaltExe, cleanPythonEnv } from "./basalt-install";
import type { CatalogModel, RuntimeVariant } from "./catalog";
import type { EnginePlan } from "./engine";
import { detectGpu, processGpuMemory } from "./hardware";
import { ENGINE_PORT, IS_WINDOWS, paths } from "./paths";
import type { LlamaTimings } from "./stats";

/** Its own key: llama-server's shows in the list of processes, this one doesn't. */
export const BASALT_KEY = randomBytes(24).toString("hex");

export function isBasalt(model: Pick<CatalogModel, "engine"> | null | undefined): boolean {
  return model?.engine === "basalt";
}

// --- catalogue -------------------------------------------------------------

/** Models in the order they are offered: Basalt's come last, but for the one recommended on this PC (basaltRecommended). */
export function rankBasalt(models: CatalogModel[], recommended: string | null): CatalogModel[] {
  const own = models.filter(isBasalt);
  const first = own.filter((m) => m.id === recommended);
  return [...first, ...models.filter((m) => !isBasalt(m)), ...own.filter((m) => !first.includes(m))];
}

/** Whether a model may be recommended without being asked for. */
export function mayRecommend(model: CatalogModel, recommended: string | null): boolean {
  return !isBasalt(model) || model.id === recommended;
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
/**
 * Our sum comes out too high against the engine's: closer than this, let the engine decide. By
 * 770 MiB at worst: with 14861 MiB free by nvidia-smi it refused 64K/300 for only 11 MiB, and
 * loaded 48K/300. (490 MiB less by nvidia-smi are only ~50 less for the engine.) A tight step
 * skipped by mistake costs DFlash-2, so those get the wide margin; a roomy one only costs its room.
 */
const DOUBT_MIB = { tight: 1024, roomy: 384 };
const TIGHT_RESERVE_MIB = 512;
/** Starts for one load, at most: each refusal takes about 10 s. */
const MAX_TRIES = 5;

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
  const fitting = free === null ? all : all.filter((step) => stepNeedsMiB(model, step) <= free + (step.reserveMiB <= TIGHT_RESERVE_MIB ? DOUBT_MIB.tight : DOUBT_MIB.roomy));
  if (fitting.length === 0) return [all.reduce((a, b) => (stepNeedsMiB(model, b) < stepNeedsMiB(model, a) ? b : a))];
  // Too many: keep the best ones and the last three (48K and 32K with DFlash-2, then without it).
  // What goes in between needs less than a step our sum, always too high, already accepts.
  return fitting.length > MAX_TRIES ? [...fitting.slice(0, MAX_TRIES - 3), ...fitting.slice(-3)] : fitting;
}

// --- plan and launch -------------------------------------------------------

/** makePlan() for Basalt. Vision waits in RAM and the drafter is in the pack: nothing to weigh, no reinforced streamer profile. */
export function basaltPlan(
  model: CatalogModel,
  exe: string,
  variant: RuntimeVariant,
  settings: LocalSettings,
  revision: string,
  streamingApp: string | null = null,
): EnginePlan {
  const streamerActive = streamerWanted(streamerModeOf(settings), streamingApp);
  return {
    model,
    exe,
    variant,
    speculative: settings.speculative === "none" ? "none" : "dflash",
    vision: settings.vision,
    visionOnCpu: false,
    streamingApp,
    streamerActive,
    streamer: false,
    streamerFallback: null,
    streamerFiles: streamerActive && settings.streamerFiles,
    cudaGraphs: false,
    glimmerReady: false,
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
    // v0.11.0 sends a wrong call when Muse drafts one in its thinking: the draft starts the tool
    // grammar, which then masks the real one (basalt #4214, fixed after this version). Measured on
    // a hard case: 6 right calls of 12 with the grammar, 24 of 24 without. See withoutGrammar().
    "--no-grammar",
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
  // Without a number, it never started.
  return proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null;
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

export type BasaltFailure = "context" | "memory" | "cublas" | "python" | "driver" | "timeout" | "launch" | "crash";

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
  launch: "Windows n'a pas pu lancer Basalt : son programme manque ou est bloqué (antivirus ?).",
  timeout: "Basalt a mis trop de temps à charger le modèle.",
  crash: "Basalt s'est arrêté de façon inattendue.",
};

/** Failures since Paseo started, by model; "*" for what would stop every pack. Never retried by itself before the next start. */
const failures = new Map<string, string>();

export function noteBasaltFailure(modelId: string, kind: BasaltFailure): string {
  const reason = REASONS[kind];
  failures.set(["cublas", "python", "driver", "launch"].includes(kind) ? "*" : modelId, reason);
  return reason;
}

export function basaltFailed(modelId: string): string | null {
  return failures.get(modelId) ?? failures.get("*") ?? null;
}

export function forgetBasaltFailures(): void {
  failures.clear();
}

/** llama.cpp models that stand in for a Basalt one, best first, unless the pack names its own (`basalt.standIns`). */
const STAND_INS = ["muse-glimmer-1.5-30b-24", "muse-glimmer-1.5-30b-16"];

/** Those this PC can hold, by the catalogue's own figures. */
function standInsFor(model: CatalogModel, models: CatalogModel[], vramGb: number, ramGb: number): CatalogModel[] {
  return (model.basalt?.standIns ?? STAND_INS).map((id) => models.find((m) => m.id === id))
    .filter((m): m is CatalogModel => !!m && vramGb >= m.minVramGb && ramGb >= (m.minRamGb ?? 0));
}

/** What to say after "Basalt could not be installed": a first install has nothing else to serve with. */
export function withoutBasalt(model: CatalogModel, models: CatalogModel[], vramGb: number, ramGb: number): string {
  const [first] = standInsFor(model, models, vramGb, ramGb);
  return first
    ? `Pour t'en passer : installe « ${first.label} » et le moteur llama.cpp dans IA locale.`
    : "Pour t'en passer : choisis un autre modèle dans IA locale.";
}

/**
 * The model that will really serve when `model` is asked for: itself, or, when Basalt can't,
 * the llama.cpp Muse Glimmer already on this PC, with the reason. `fits` is the plan's own
 * check, with the VRAM budget of the settings. Throws, with what to download, when there is
 * none. Any other model comes back untouched.
 */
export function servingModel(
  model: CatalogModel,
  o: { card: GpuInfo | null; exe: string | null; models: CatalogModel[]; usable(m: CatalogModel): boolean; fits?(m: CatalogModel): boolean; ramGb: number; eligible?: boolean },
): { model: CatalogModel; notice?: string } {
  if (!isBasalt(model)) return { model };
  const failed = basaltFailed(model.id);
  const eligible = o.eligible ?? basaltEligible(o.card);
  const why = !eligible
    ? "Le moteur Basalt demande Windows, une carte NVIDIA RTX 50 (Blackwell) et un pilote 580 ou plus récent."
    : (failed ?? (o.exe ? null : "Le moteur Basalt n'est pas installé."));
  if (!why) return { model };
  const vramGb = o.card ? Math.round(o.card.vramTotalMiB / 1024) : 0;
  // Failed: the same model on the other engine. Never possible on this card: whatever serves here, best first.
  const own = standInsFor(model, o.models, vramGb, o.ramGb);
  // A pack that names its own stand-ins (uncensored) gets no other: not the original model by surprise.
  const others = eligible || model.basalt?.standIns ? [] : o.models.filter((m) => (m.engine ?? "llama") === "llama" && !m.appleOnly && !own.includes(m));
  const onThisPc = [...own, ...others.filter((m) => vramGb >= m.minVramGb && o.ramGb >= (m.minRamGb ?? 0))];
  const fitting = onThisPc.filter((m) => o.fits?.(m) ?? true);
  const again = failed ? " Basalt sera réessayé au prochain démarrage de Paseo." : o.exe || !eligible ? "" : " Pour l'installer : « Moteur d'IA », dans IA locale.";
  const standIn = fitting.find(o.usable);
  if (standIn) return { model: standIn, notice: `${why} « ${standIn.label} » (llama.cpp) sert à la place.${again}` };
  const wanted = fitting[0];
  const none = `Aucun modèle llama.cpp équivalent ne tient ${onThisPc.length > 0 ? "dans ton budget de VRAM : augmente-le ou choisis" : "sur ce PC : choisis"}-en un autre dans IA locale.`;
  throw new Error(`${why} ${wanted ? `Installe « ${wanted.label} » et le moteur llama.cpp dans IA locale : ils prendront le relais.` : none}${again}`);
}

// --- loading ---------------------------------------------------------------

/** In place of the program's name when the streamer mode is on by hand. */
export const STREAMER_MODE = "Mode streamer";

export interface BasaltLoad {
  plan: EnginePlan;
  gpu: GpuInfo | null;
  freeMiB: number | null;
  /** What VRAM is kept for: a program, STREAMER_MODE, or null. */
  streamingApp: string | null;
  port: number;
  modelFile: string;
  status: { notice: string | null; error: string | null; state: string; speculative: string | null };
  /** One start, from spawn to ready (engine.ts, launch()). */
  launch(basalt: BasaltLaunch): Promise<"ok" | "memory" | "error">;
  superseded(): boolean;
  /** Somebody asked for a stop since this load was asked for. */
  stopped(): boolean;
  /** Exit code of the last launcher, when it ended by itself. */
  exitCode(): number | null;
}

/** What the user should know about the way the model was loaded, or null. */
export function stepNotice(plan: Pick<EnginePlan, "model" | "speculative" | "ctx">, step: BasaltStep, streamingApp: string | null): string | null {
  const said: string[] = [];
  if (!step.dflash && plan.speculative !== "none") said.push("le décodeur DFlash-2 est coupé (réponses plus lentes)");
  if (step.ctx < (plan.ctx ?? 65536)) said.push(`contexte de ${Math.round(step.ctx / 1024)}K`);
  if (streamingApp) return `${[`${streamingApp === STREAMER_MODE ? streamingApp : `${streamingApp} détecté`} : ${(step.reserveMiB / 1024).toFixed(1).replace(".", ",")} Gio de VRAM laissés libres`, ...said].join(", ")}.`;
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
  /** Stopped on request: neither a failure to remember, nor a reason to load llama.cpp. */
  const halt = () => {
    if (!l.stopped()) return;
    status.state = "stopped";
    status.error = null;
    throw new Error("Chargement de Basalt arrêté.");
  };
  halt();
  // The card was read again for this load: it may no longer be the one the plan was made for.
  if (!l.gpu || !basaltEligible(l.gpu)) return fail("La carte utilisée ne convient pas à Basalt : il demande une carte NVIDIA RTX 50 (Blackwell) et un pilote 580 ou plus récent.");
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
  for (const step of steps) {
    // Right before each start: asked for while no process existed, a stop had nothing to end.
    if (l.superseded()) return;
    halt();
    status.state = "starting";
    status.error = null;
    const basalt: BasaltLaunch = {
      args: basaltArgs(plan, { ...step, modelFile: l.modelFile, keyFile, port: l.port, gpuIndex: l.gpu.index }),
      env: basaltEnv(),
      output: "",
      started: (proc) => {
        // Without a listener, a program Windows can't start would take the whole plugin down.
        proc.on("error", () => (refused ||= proc.pid === undefined));
        trackBasalt(proc, l.freeMiB, { modelId: plan.model.id, port: l.port, status, output: () => basalt.output });
      },
      ready: async (proc, timeoutMs) => {
        const served = await waitBasaltReady(proc, { port: l.port, key: BASALT_KEY, modelId: plan.model.id, timeoutMs });
        void watchEngine(proc);
        return served;
      },
    };
    let refused = false;
    let outcome: "ok" | "memory" | "error" = "error";
    try {
      writeFileSync(keyFile, `${BASALT_KEY}\n`, { mode: 0o600 });
      outcome = await l.launch(basalt);
    } catch {
      // Some refusals are thrown at once instead.
      refused = true;
    } finally {
      // Read once, at start.
      try {
        rmSync(keyFile, { force: true });
      } catch {
        // Held by another program: written over by the next load, and the key dies with this session.
      }
    }
    if (l.superseded()) return;
    if (outcome === "ok" && !l.stopped()) {
      status.notice = stepNotice(plan, step, l.streamingApp) ?? status.notice;
      if (!step.dflash) status.speculative = "none";
      return;
    }
    await settleBasalt();
    if (l.superseded()) return;
    halt();
    if (status.error === portMessage(l.port)) return fail(status.error);
    kind = refused ? "launch" : basaltFailure(basalt.output, l.exitCode(), status.error ?? "");
    if (kind !== "context" && kind !== "memory") break;
  }
  const reason = noteBasaltFailure(plan.model.id, kind);
  fail(l.streamingApp && (kind === "context" || kind === "memory") ? `${reason} ${l.streamingApp === STREAMER_MODE ? "Le mode streamer est actif : de la VRAM est réservée au direct." : `${l.streamingApp} est ouvert : de la VRAM lui est réservée.`}` : reason);
}

// --- processes -------------------------------------------------------------

/** What is watched and reported while a launcher runs. */
export interface BasaltRun {
  modelId: string;
  port: number;
  status: { state: string; error: string | null };
  /** The end of what the engine printed. */
  output(): string;
}

interface Tracked {
  proc: ChildProcess;
  /** Free VRAM before the launch. */
  baselineMiB: number | null;
  run: BasaltRun | null;
  tree: Set<number>;
  /** The second basalt.exe: it computes and holds the VRAM. Known once the model is ready. */
  enginePid: number | null;
  watch: ReturnType<typeof setInterval> | null;
  died: boolean;
  stopping: Promise<void> | null;
  /** Why the last stop is not complete: nothing else may be loaded. */
  problem: string | null;
}

let tracked: Tracked | null = null;

const TRACE_KEPT = "Basalt est arrêté, mais Windows a refusé d'effacer sa trace (state.json, dans le dossier de données d'IA locale) : aucun autre modèle n'est chargé. Réessaie dans un instant.";
const VRAM_HELD = "Basalt est arrêté, mais Windows n'a pas encore rendu sa mémoire de la carte : aucun autre modèle n'est chargé. Réessaie dans un instant, ou redémarre le PC.";

export function trackBasalt(proc: ChildProcess, baselineMiB: number | null, run: BasaltRun | null = null): void {
  const mine: Tracked = {
    proc, baselineMiB, run, tree: new Set(proc.pid ? [proc.pid] : []), enginePid: null, watch: null, died: false, stopping: null, problem: null,
  };
  tracked = mine;
  // What the plugin before this one left is settled by now: the trace on the disk becomes ours.
  looked ??= Promise.resolve();
  // The launcher ended by itself: nothing of its tree may keep the VRAM.
  proc.once("exit", () => void takeDown(mine));
  // Python is up by then: known while the weights load, its processes can be found without the launcher.
  setTimeout(() => {
    if (mine.tree.size < 2 && !mine.stopping) void rememberTree(mine);
  }, 3000).unref();
}

export function isBasaltProcess(proc: ChildProcess): boolean {
  return tracked?.proc === proc;
}

/** [pid, parent, image name] */
type Row = [number, number, string?];

/** Processes running from the engine's folder (its Python lives there too). Null when Windows won't list them. */
async function processesIn(dir: string): Promise<Row[] | null> {
  if (!IS_WINDOWS) return null;
  try {
    // Through a junction, Windows gives some of them the link's path and Python the real one.
    // The folders go through the environment: no quoting, whatever their names hold.
    const dirs = [...new Set([dir, realpathSync.native(dir)])].map((d) => d + sep).join("|");
    const { stdout } = await execCommand(
      "powershell.exe",
      [
        "-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $path = $_.ExecutablePath; $path -and ($env:CAPET_BASALT_DIRS.Split('|') | Where-Object { $path.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }) } | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.Name)\" }",
      ],
      { timeout: 15_000, env: { ...process.env, CAPET_BASALT_DIRS: dirs } },
    );
    return stdout.trim().split(/\r?\n/).map((line) => line.split(" ")).map(([pid, parent, name]): Row => [Number(pid), Number(parent), name]).filter(([pid]) => pid > 0);
  } catch {
    return null;
  }
}

/** Every Basalt process running from our copy, ours or not. */
export const basaltProcesses = async () => (await processesIn(basaltDir())) ?? [];

/** Those of `rows` that are, or descend from, one of `roots`. Nothing else is ever ours to stop. */
export function treeOf(rows: Row[], roots: Iterable<number>): number[] {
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

/** Access refused means it exists: Windows answers so for a process that is still closing. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) return false;
    await pause(100);
  }
  return true;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Stop these processes and the ones they started. Returns every one it aimed at, for the
 * caller to check: taskkill's own answer proves nothing. Null when Windows won't list them.
 */
async function killTree(roots: Iterable<number>, dir: string): Promise<Set<number> | null> {
  const known = new Set(roots);
  const ours = new Set<number>();
  for (let round = 0; round < 2; round++) {
    // In our folder, so ours: a number Windows gave to another program since is not.
    const rows = await processesIn(dir);
    if (!rows) return round === 0 ? null : ours;
    const pids = treeOf(rows, known);
    if (pids.length === 0) break;
    for (const pid of pids) known.add(pid), ours.add(pid);
    await execCommand("taskkill.exe", ["/T", "/F", ...pids.flatMap((pid) => ["/PID", String(pid)])], { timeout: 10_000 }).catch(() => {});
    if (await until(() => !pids.some(alive), 4000)) break;
  }
  return ours;
}

/** Note the whole tree once it is up: a server whose launcher died can still be told from the rest. */
async function rememberTree(mine: Tracked): Promise<void> {
  const { proc } = mine;
  if (!proc.pid) return;
  const rows = (await processesIn(basaltDir())) ?? [];
  for (const pid of treeOf(rows, [proc.pid])) mine.tree.add(pid);
  mine.enginePid = rows.find(([pid, , name]) => pid !== proc.pid && mine.tree.has(pid) && name?.toLowerCase() === "basalt.exe")?.[0] ?? null;
  if (tracked !== mine || mine.stopping || gone(proc)) return;
  try {
    writeFileSync(paths.state, JSON.stringify({ enginePid: proc.pid, basaltTree: [...mine.tree] }));
  } catch {
    // engine.ts wrote the launcher's number.
  }
}

/** Whether Basalt's server says its engine is gone. False when it doesn't answer: its own death ends the launcher. */
async function serverLostEngine(port: number): Promise<boolean> {
  const health = (await getJson(port, "/health")) as Health | null;
  return health?.service === "basalt" && health.loaded === false;
}

/**
 * Follow the engine itself. When it alone dies, Basalt's server stays up and starts another
 * one at the next request (v0.11.0 has no option against it): the launcher never ends.
 */
async function watchEngine(proc: ChildProcess): Promise<void> {
  const mine = tracked;
  if (!mine?.run || mine.proc !== proc) return;
  const { run } = mine;
  await rememberTree(mine);
  if (tracked !== mine || mine.stopping) return;
  let asking = false;
  mine.watch = setInterval(async () => {
    if (asking || run.status.state !== "ready") return;
    asking = true;
    const lost = mine.enginePid === null ? await serverLostEngine(run.port) : !alive(mine.enginePid);
    asking = false;
    if (lost) engineDied(mine);
  }, 500);
  mine.watch.unref();
}

/** The engine died in service: remember it, and take the rest down before the server starts another. */
function engineDied(mine: Tracked): void {
  if (mine.died || mine.stopping || !mine.run) return;
  mine.died = true;
  const { status, modelId, output } = mine.run;
  status.state = "error";
  status.error = `${noteBasaltFailure(modelId, basaltFailure(output(), null))} Voir ${join(paths.logs, "basalt.log")}`;
  void takeDown(mine);
}

/** An answer went wrong: is it because the engine is gone? Acts on it at once if so. */
async function lostEngine(): Promise<boolean> {
  const mine = tracked;
  if (!mine?.run) return false;
  // Windows and Basalt take a moment to notice.
  for (let i = 0; i < 5; i++) {
    if (i > 0) await pause(150);
    if (mine.stopping) return true;
    if ((mine.enginePid !== null && !alive(mine.enginePid)) || (await serverLostEngine(mine.run.port))) {
      engineDied(mine);
      return true;
    }
  }
  return false;
}

/** Stop Basalt: every process of its tree gone, then its VRAM back. Asked twice, waits for the same stop. */
export function stopBasalt(proc: ChildProcess): Promise<void> {
  const mine = tracked;
  return mine?.proc === proc ? takeDown(mine) : terminateProcess(proc);
}

/** Never rejects: what is left is told in `problem` and in the status, and the next call tries again. */
function takeDown(mine: Tracked): Promise<void> {
  mine.stopping ??= (async () => {
    const { proc } = mine;
    if (mine.watch) clearInterval(mine.watch);
    mine.problem = null;
    const listed = await killTree(mine.tree, basaltDir());
    const ours = listed ?? new Set(mine.tree);
    // Nothing found that way (PowerShell blocked): the SDK stops the tree from its root.
    if (!gone(proc)) {
      await terminateProcess(proc).catch(() => {});
      if (!(await until(() => gone(proc), 5000))) proc.kill("SIGKILL");
    }
    for (const pid of ours) mine.tree.add(pid);
    await until(() => ![...ours].some(alive), 2000);
    const left = [...ours].filter(alive);
    if (left.length > 0) {
      mine.problem = listed
        ? `Basalt n'a pas pu être arrêté en entier (processus ${left.join(", ")}) et occupe encore la carte : aucun autre modèle n'est chargé. Termine-le dans le Gestionnaire des tâches ou redémarre le PC, puis réessaie.`
        : "Windows ne permet pas de vérifier que Basalt est arrêté en entier : aucun autre modèle n'est chargé. Réessaie dans un instant, ou redémarre le PC.";
    } else if (!(await vramBack(mine.baselineMiB, mine.tree))) {
      mine.problem = VRAM_HELD;
    } else if (tracked === mine && !(await forgetTree())) {
      mine.problem = TRACE_KEPT;
    }
    if (mine.problem === null) return;
    mine.stopping = null;
    if (mine.run) Object.assign(mine.run.status, { state: "error", error: mine.problem });
  })().catch((error: Error) => {
    // Kept as it is, this failure would answer every later load.
    mine.stopping = null;
    mine.problem = `Basalt n'a pas pu être arrêté : ${error.message}`;
  });
  return mine.stopping;
}

/** Wait for the last Basalt, if any, to be entirely gone. Another engine must not load before: throws if it isn't. */
export async function settleBasalt(): Promise<void> {
  await settleOrphan();
  const mine = tracked;
  if (!mine) return;
  await takeDown(mine);
  if (mine.problem !== null) throw new Error(mine.problem);
  if (tracked === mine) tracked = null;
}

/**
 * The driver frees the memory a moment after the process: wait until what was free before is
 * free again, or no longer moves. Staying low is no proof against us, a game may have taken it:
 * false only when Windows still counts memory on the card for one of our `pids`.
 */
async function vramBack(baselineMiB: number | null, pids: Iterable<number>): Promise<boolean> {
  if (baselineMiB === null) return true;
  let last = -1;
  let still = 0;
  for (let i = 0; i < 16 && still < 3; i++) {
    const free = (await detectGpu())?.vramFreeMiB;
    if (free === undefined || free >= baselineMiB - 512) return true;
    still = Math.abs(free - last) <= 32 ? still + 1 : 0;
    last = free;
    await pause(500);
  }
  return released(pids);
}

/**
 * Whether Windows no longer counts memory on the card for these processes, once dead. One that
 * lives by now is another program with the same number: a second try asks about all of them.
 */
async function released(pids: Iterable<number>): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    if (i > 0) await pause(1000);
    const used = await Promise.all([...pids].filter((pid) => !alive(pid)).map((pid) => processGpuMemory(pid)));
    if (!used.some((u) => u && u.dedicatedMiB > 256)) return true;
  }
  return false;
}

/** Basalt's processes as state.json has them, or none: llama-server leaves no `basaltTree` there. */
function recordedTree(): number[] {
  try {
    const state = JSON.parse(readFileSync(paths.state, "utf8")) as { basaltTree?: unknown };
    return Array.isArray(state.basaltTree) ? state.basaltTree.filter((pid): pid is number => Number.isSafeInteger(pid) && pid > 0) : [];
  } catch {
    return [];
  }
}

/**
 * Stopped for good: the next start of Paseo has nothing to look for. False when Windows won't
 * delete the file (an antivirus reading it, usually for a moment): the next load tries again.
 */
async function forgetTree(): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    if (i > 0) await pause(200);
    if (recordedTree().length === 0) return true;
    try {
      rmSync(paths.state, { force: true });
      return true;
    } catch {
      // Again.
    }
  }
  return false;
}

/** The first look at what the plugin before this one left. Null until the gateway is ours. */
let looked: Promise<void> | null = null;
/** What it left and is not gone yet. */
let orphans: number[] = [];

/**
 * Basalt left behind by a plugin that died: only the processes it recorded and those they
 * started, and only from our engine folder. Never rejects: settleBasalt() holds every load
 * back until they are gone.
 */
export function killBasaltOrphan(): Promise<void> {
  orphans = recordedTree();
  looked = clearOrphans().then(() => {}, () => {});
  return looked;
}

/** Why something of it is still in the way, or null. Without a trace of Basalt, returns at once. */
async function clearOrphans(): Promise<string | null> {
  if (orphans.length === 0) return null;
  const ours = await killTree(orphans, basaltDir());
  let left: number[];
  if (ours) {
    left = [...ours].filter(alive);
  } else {
    // No list of folders: a name is enough to hold a load back, not to stop anything, nor to have it stopped.
    const named = await Promise.all(orphans.filter(alive).map(async (pid) => ((await namedLikeBasalt(pid)) ? [pid] : [])));
    left = named.flat();
  }
  orphans = [...new Set([...orphans, ...(ours ?? [])])];
  if (left.length > 0) {
    if (!ours) return "Windows ne permet pas de vérifier si Basalt, lancé avant le redémarrage de Paseo, tourne encore : aucun modèle n'est chargé. Réessaie dans un instant, ou redémarre le PC.";
    return `Basalt, lancé avant le redémarrage de Paseo, tourne encore (processus ${left.join(", ")}) et occupe la carte : aucun modèle n'est chargé. Termine-le dans le Gestionnaire des tâches ou redémarre le PC, puis réessaie.`;
  }
  if (!(await released(orphans))) return VRAM_HELD;
  if (!(await forgetTree())) return TRACE_KEPT;
  orphans = [];
  return null;
}

async function namedLikeBasalt(pid: number): Promise<boolean> {
  try {
    const { stdout } = await execCommand("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { timeout: 10_000 });
    return /^"(basalt|python)\.exe"/im.test(stdout);
  } catch {
    return true;
  }
}

/** Every load goes through here, whichever engine it is for and whoever asked. */
async function settleOrphan(): Promise<void> {
  if (!looked) {
    // Not our gateway (yet): that Basalt may be serving another Paseo.
    if (recordedTree().some(alive)) throw new Error("IA locale vérifie encore si un Basalt précédent tourne, ou un autre Paseo s'en sert. Réessaie dans un instant.");
    return;
  }
  await looked;
  const problem = await clearOrphans();
  if (problem !== null) throw new Error(problem);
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
 * Adapts a request to a Basalt started with --no-grammar. A tool marked `strict` would turn the
 * faulty tool grammar back on for its request. An imposed JSON answer, refused without a grammar,
 * is asked for as strict, which only constrains that answer. Both at once can't be: returns why.
 */
export function withoutGrammar(json: Record<string, any>): string | null {
  const loosen = (tool: any): void => {
    if (!tool || typeof tool !== "object") return;
    delete tool.strict;
    loosen(tool.function);
    if (Array.isArray(tool.tools)) tool.tools.forEach(loosen);
  };
  const tools = Array.isArray(json.tools) ? json.tools : [];
  tools.forEach(loosen);
  // Chat completions, then the Responses API.
  const chat = json.response_format;
  const format = chat ?? json.text?.format;
  if (format?.type !== "json_schema" && format?.type !== "json_object") return null;
  if (tools.length > 0 && json.tool_choice !== "none") {
    return "IA locale : avec le moteur Basalt, une réponse en JSON imposé et des outils ne vont pas dans la même demande. Retire l'un des deux, ou choisis un modèle llama.cpp.";
  }
  const spec = format.type === "json_object" ? { name: "json", schema: { type: "object" } } : chat ? format.json_schema : format;
  if (chat) json.response_format = { type: "json_schema", json_schema: { ...spec, strict: true } };
  else json.text = { ...json.text, format: { ...spec, type: "json_schema", strict: true } };
  return null;
}

/** How each API ends a stream, and reports an error in it (Basalt's serve/handler*.py). */
interface Protocol {
  done: RegExp;
  failed: RegExp;
  body(message: string): object;
  event(message: string): string;
}

const openai = (message: string) => ({ error: { type: "server_error", message } });
const anthropic = (message: string) => ({ type: "error", error: { type: "api_error", message } });
/** Chat and plain completions. */
const CHUNKS: Protocol = {
  done: /^data: ?\[DONE\]/m,
  failed: /^data: ?\{"error"/m,
  body: openai,
  event: (message) => `data: ${JSON.stringify(openai(message))}\n\n`,
};
const PROTOCOLS: Record<string, Protocol> = {
  "/v1/messages": {
    done: /^event: ?message_stop/m,
    failed: /^event: ?error/m,
    body: anthropic,
    event: (message) => `event: error\ndata: ${JSON.stringify(anthropic(message))}\n\n`,
  },
  "/v1/responses": {
    done: /^event: ?response\.(completed|incomplete)/m,
    failed: /^event: ?(response\.failed|error)/m,
    body: openai,
    event: (message) => `event: error\ndata: ${JSON.stringify({ type: "error", code: "server_error", message, param: null })}\n\n`,
  },
};

/** Whether an event's data came through to its last character. */
function whole(event: string): boolean {
  const data = event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n").trim();
  if (data === "[DONE]") return true;
  try {
    JSON.parse(data);
    return true;
  } catch {
    return false;
  }
}

export const BASALT_DIED = "IA locale : le moteur s'est arrêté pendant la réponse. Relance ta demande.";

/**
 * Forward a Basalt answer. Three differences with llama-server:
 * - its `timings` only come with the last chunk, so the running count is read from /slots
 *   (`onTimings`, the live tok/s counter);
 * - it closes the connection at the end of a stream, so an engine that dies half-way can look
 *   like a finished answer: a stream without its protocol's last event ends with an error;
 * - its server outlives its engine, reports the error, closes the stream properly and would
 *   start another engine: that error is replaced by ours, and Basalt is stopped.
 * Never replayed: the agent may have acted on the first half.
 * Returns what to call when the connection to the engine breaks.
 */
export function pipeBasalt(upstream: IncomingMessage, res: ServerResponse, path: string, onTimings: ((t: LlamaTimings) => void) | null): () => void {
  const route = path.split("?")[0];
  const protocol = PROTOCOLS[route] ?? CHUNKS;
  const status = upstream.statusCode ?? 502;
  const stream = status === 200 && !!upstream.headers["content-type"]?.includes("text/event-stream");
  /** An event not complete yet; for a 5xx, the whole body. */
  let held = "";
  /** The last event went by. */
  let done = false;
  /** Our error was sent: nothing may follow. */
  let failed = false;
  let counted = false;

  const out = new Transform({
    transform(chunk: Buffer, _encoding, next) {
      if (!stream && status < 500) return next(null, chunk);
      held += chunk.toString("latin1");
      if (!stream) return next();
      void events().then(() => next(), next);
    },
    flush(next) {
      void finish().then(() => next(), next);
    },
  });
  async function events(): Promise<void> {
    for (let end; !failed && (end = held.indexOf("\n\n")) >= 0; ) {
      const event = held.slice(0, end + 2);
      held = held.slice(end + 2);
      await take(event);
    }
  }
  async function take(event: string): Promise<void> {
    if (event.includes('"timings"')) counted = true;
    const error = protocol.failed.test(event);
    if (error && (await lostEngine())) return fail();
    if (error || (protocol.done.test(event) && whole(event))) done = true;
    out.push(Buffer.from(event, "latin1"));
  }
  function fail(): void {
    failed = true;
    out.push(protocol.event(BASALT_DIED));
  }
  async function finish(): Promise<void> {
    if (!stream) {
      if (status < 500) return;
      const lost = await lostEngine();
      const body = lost ? Buffer.from(JSON.stringify(protocol.body(BASALT_DIED))) : Buffer.from(held, "latin1");
      const { "transfer-encoding": _, ...headers } = upstream.headers;
      res.writeHead(status, { ...headers, "content-type": lost ? "application/json; charset=utf-8" : headers["content-type"], "content-length": String(body.length) });
      out.push(body);
      return;
    }
    // Without its blank line, the last event counts only if its data is all there.
    if (!failed && protocol.done.test(held) && whole(held)) await take(`${held.trimEnd()}\n\n`);
    if (done || failed) return;
    await lostEngine();
    fail();
  }

  if (stream || status < 500) res.writeHead(status, upstream.headers);
  let asking = false;
  const poll = stream && onTimings && protocol === CHUNKS ? setInterval(readSlot, 500) : null;
  async function readSlot(): Promise<void> {
    if (asking) return;
    asking = true;
    const t = slotToTimings(await getJson(ENGINE_PORT, "/slots"));
    asking = false;
    // The last chunk's own figures are exact: nothing after them.
    if (t && !counted && !out.writableEnded) onTimings?.(t);
  }
  const end = () => {
    if (poll) clearInterval(poll);
    if (out.destroyed || out.writableEnded) return;
    // A plain answer cut short: so is ours, its length tells.
    if (!stream && status < 500 && !upstream.complete) return void res.destroy();
    out.end();
  };
  upstream.on("end", end);
  upstream.on("error", end);
  upstream.on("close", end);
  res.on("close", () => {
    if (poll) clearInterval(poll);
    out.destroy();
  });
  out.on("error", () => res.destroy());
  upstream.pipe(out, { end: false });
  out.pipe(res);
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

function getJson(port: number, path: string): Promise<unknown> {
  return new Promise((resolve) => {
    const req = get({ host: "127.0.0.1", port, path, headers: { authorization: `Bearer ${BASALT_KEY}` }, timeout: 2000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (text: string) => (body += text));
      res.on("error", () => resolve(null));
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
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
