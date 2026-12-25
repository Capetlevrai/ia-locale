import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, readFileSync, writeFileSync } from "node:fs";
import { constants as osConstants, cpus, freemem, setPriority, totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import type { EngineStatus, GpuInfo, GpuVendor } from "../shared/rpc";
import { streamerModeOf, type LocalSettings } from "../shared/settings";
import { streamerWanted } from "../shared/streamer";
import * as basaltEngine from "./basalt";
import { isRocm, type CatalogModel, type RuntimeVariant } from "./catalog";
import { detectGpu, detectStreamingApp, portOwners, processGpuMemory, rocmCard, virtualMemory, vulkanCard } from "./hardware";
import { ENGINE_PORT, IS_WINDOWS, paths } from "./paths";
import {
  dropStrataTokenizer, strataAppDir, strataEngineLog, strataEnginePid, strataEnv, strataFailure, strataRamKeepGib, strataRamProblem,
  strataReserveMiB, writeStrataConfig,
} from "./strata";
import { ensureChatTemplate } from "./templates";

export interface EnginePlan {
  model: CatalogModel;
  /** Streaming program seen when the plan was made, or null. */
  streamingApp: string | null;
  /** Streamer mode on, any machine: more free VRAM, reduced priority, automatic context capped, no CUDA graphs. */
  streamerActive: boolean;
  /** On top of it, the reinforced profile (RTX 4090, Windows, STREAMER_MODELS). */
  streamer: boolean;
  /** Automatic mode: what replaces the reinforced profile when too little VRAM is free. Null: refuse to load. */
  streamerFallback: { ctx: number | null; temperature: number } | null;
  /** Demo agent: files only. */
  streamerFiles: boolean;
  /** llama.cpp on CUDA: record and replay GPU commands. */
  cudaGraphs: boolean;
  /** The Glimmer engine is installed and opted in for this model: tried first, see glimmerLaunch. */
  glimmerReady: boolean;
  exe: string;
  variant: RuntimeVariant;
  speculative: "none" | "mtp" | "dflash";
  vision: boolean;
  /** Vision projector on the CPU: no VRAM, slower image reading. */
  visionOnCpu: boolean;
  /** Fixed context, or null to let llama.cpp --fit size it to free VRAM. */
  ctx: number | null;
  /** Budget mode: the engine may use at most this much VRAM. */
  budgetMiB: number | null;
  revision: string;
  /** Sampling temperature: user override or the model's recommended value. */
  temperature: number;
  /** AMD card, Linux, Vulkan engine: tuned placement, see AMD_LINUX_FIT_MARGIN_MIB. */
  amdLinux: boolean;
  /** Shown with the engine status: why this is not the engine that was asked for. */
  notice?: string;
  /** llama.cpp in place of Basalt: `notice` says why, and must outlive the other ones of the load. */
  standsIn?: true;
}

const LOG_LINES = 40;

let child: ChildProcess | null = null;
/** The plan as asked for. load() works on copies when it moves the projector or caps the context. */
let current: EnginePlan | null = null;
/** planKey(current): what the engine really runs with, after load() fell back from the reinforced profile too. */
let requestedKey: string | null = null;
/** planKey(current) as asked for, before any of that. */
let askedKey: string | null = null;
let starting: Promise<void> | null = null;
/** The plan `starting` is loading. */
let startingPlan: EnginePlan | null = null;
/** Bumped by each new start: a load that is no longer the latest gives up. */
let generation = 0;

/**
 * llama-server listens on its own local port: without a key, any web page in the user's
 * browser could use the model there, around the gateway's checks. New at each plugin start.
 */
const ENGINE_KEY = randomBytes(24).toString("hex");

export function engineKey(): string {
  return basaltEngine.isBasalt(current?.model) ? basaltEngine.BASALT_KEY : ENGINE_KEY;
}

class Superseded extends Error {}

/** Terminations in progress, one per process. */
const dying = new WeakMap<ChildProcess, Promise<void>>();

/**
 * Stop a llama-server and wait until it is gone. Asked twice for the same process (a load
 * replaced by another while it stops), both callers wait on the same termination: a second
 * terminate on a process already exiting never returned, and the engine stayed "stopped"
 * for good. Never waits more than 20 s.
 */
function terminate(proc: ChildProcess): Promise<void> {
  if (basaltEngine.isBasaltProcess(proc)) return basaltEngine.stopBasalt(proc);
  if (proc.exitCode !== null) return Promise.resolve();
  let pending = dying.get(proc);
  if (!pending) {
    const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 20_000));
    pending = Promise.race([terminateProcess(proc).then(() => exited, () => exited), exited, timeout]).then(() => {
      // Still there after 20 s: take it down the hard way so its VRAM is freed.
      if (proc.exitCode === null) proc.kill("SIGKILL");
    });
    dying.set(proc, pending);
  }
  return pending;
}
type RuntimeStatus = Omit<EngineStatus, "paused">;
const status: RuntimeStatus = {
  state: "stopped",
  modelId: null,
  engineName: null,
  ctx: null,
  speculative: null,
  vision: false,
  vramBudgetMiB: null,
  vramUsedMiB: null,
  notice: null,
  error: null,
  logTail: [],
  appliedRevision: null,
};

export function engineStatus(): RuntimeStatus {
  return status;
}

export function currentPlan(): EnginePlan | null {
  return current;
}

export function modelPath(localName: string): string {
  const direct = join(paths.models, localName);
  if (existsSync(direct)) return direct;
  const pointer = `${direct}.path`;
  if (existsSync(pointer)) {
    try {
      const target = readFileSync(pointer, "utf8").trim();
      if (target && existsSync(target)) return target;
    } catch {
      // Ignore unreadable pointer.
    }
  }
  return direct;
}

/** Where the plugin writes a model file. Never through a « .path » pointer: modelPath() is for reading only. */
export function ownModelPath(localName: string): string {
  return join(paths.models, localName);
}

/** The single file an earlier version downloaded in place of `main` and `ple` (CatalogModel.wholeName), when it serves. */
export function wholeFile(model: Pick<CatalogModel, "main" | "ple" | "wholeName">): string | null {
  if (!model.wholeName) return null;
  if ([model.main, model.ple].every((f) => !f || existsSync(modelPath(f.localName)))) return null;
  const file = modelPath(model.wholeName);
  return existsSync(file) ? file : null;
}

/**
 * What the plugin itself wrote for a model file. Never what a « .path » pointer leads to: that
 * file is the user's, and stays when the model is deleted.
 */
export function ownModelFiles(localName: string): string[] {
  const direct = ownModelPath(localName);
  return [direct, `${direct}.part`, `${direct}.path`].filter((file) => existsSync(file));
}

/** AMD card on Linux with the Vulkan engine (Mesa RADV): see AMD_LINUX_FIT_MARGIN_MIB. */
export function isAmdLinuxVulkan(gpuVendor: GpuVendor | undefined, variant: RuntimeVariant, platform: NodeJS.Platform = process.platform): boolean {
  return gpuVendor === "amd" && platform === "linux" && variant === "vulkan";
}

/**
 * AMD + Linux + Vulkan: a MoE model that moves experts to the CPU even with the whole card
 * runs its vision projector on the CPU. Its ~0.9 GB of VRAM then holds experts, which every
 * token uses, where the projector only serves images. RX 9070 XT, Qwen4 35B-A3B 16 GB profile,
 * 64K, 16K-token prompt: 1265 -> 1595 tok/s read, 72.7 -> 82.4 written. A 2400x1600 screenshot
 * takes 7.9 s at CPU_IMAGE_TOKENS (9.4 s at full size with the projector on the card, 39 s on
 * the CPU at full size). Text answers are unchanged: same weights, same sampling.
 */
export function autoVisionOnCpu(
  model: CatalogModel,
  gpuVendor: GpuVendor | undefined,
  variant: RuntimeVariant,
  vramTotalMiB: number | null,
): boolean {
  if (!isAmdLinuxVulkan(gpuVendor, variant) || !model.moe || !model.mmproj || vramTotalMiB === null) return false;
  return moeOffload(model, vramTotalMiB - 1024, true, false);
}

/** Models of the reinforced streamer profile. */
const STREAMER_MODELS = [
  "mistral5-nemochonk-95b-ortaria-24",
  "mistral5-nemochonk-95b-strata-24",
  "muse-glimmer-1.5-30b-24",
  "muse-glimmer-1.5-30b-uncensored-24",
  "swift-qwen4-35b-a3b-24",
];
/** Free VRAM the reinforced profile needs. */
const STREAMER_MIN_FREE_MIB = 20480;
const isRtx4090 = (name: string) => /RTX 4090$/i.test(name.trim());

/** Does MTP serve on this card? Strata's launcher drops its draft on RTX 20 (compute capability 7.5). */
export function mtpWorks(model: CatalogModel, card: Partial<Pick<GpuInfo, "computeCap">> | null): boolean {
  return model.mtp && !(isStrata(model) && card?.computeCap !== undefined && card.computeCap < 8);
}

/**
 * Resolve the user's choices against what the model and disk allow. `streamingApp` is frozen
 * in the plan: the engine keeps what it was loaded with until the next load.
 */
export function makePlan(
  model: CatalogModel,
  exe: string,
  variant: RuntimeVariant,
  settings: LocalSettings,
  revision: string,
  card: Pick<GpuInfo, "vendor" | "name" | "vramTotalMiB"> & Partial<Pick<GpuInfo, "computeCap">>,
  streamingApp: string | null,
): EnginePlan {
  if (basaltEngine.isBasalt(model)) return basaltEngine.basaltPlan(model, exe, variant, settings, revision, streamingApp);
  const { vendor: gpuVendor, vramTotalMiB } = card;
  const mode = streamerModeOf(settings);
  const streamerActive = streamerWanted(mode, streamingApp);
  const streamer = streamerActive && IS_WINDOWS && gpuVendor === "nvidia" && isRtx4090(card.name) &&
    settings.contextMode !== "budget" && STREAMER_MODELS.includes(model.id);
  const dflashReady = !!model.dflash && existsSync(modelPath(model.dflash.localName));
  const mtp = mtpWorks(model, card);
  let speculative: EnginePlan["speculative"];
  switch (settings.speculative) {
    case "none":
      speculative = "none";
      break;
    case "dflash":
      speculative = dflashReady ? "dflash" : mtp ? "mtp" : "none";
      break;
    case "mtp":
      speculative = mtp ? "mtp" : "none";
      break;
    default:
      if (dflashReady && model.dflash?.defaultOn) {
        speculative = "dflash";
        break;
      }
      // Automatic: no MTP on AMD cards. Vulkan reallocates its compute buffer on the first
      // request and the driver can keep it outside the card (llama.cpp #30688). With ROCm,
      // same model and driver, MTP writes faster (16 -> 21 tok/s) but reads prompts 4x
      // slower (524 -> 136, #31495): a loss on an agent's long prompts. A tester's
      // RX 9070 XT wrote faster with it under Vulkan (6.3 against 4.9 tok/s) while part of
      // the model sat in shared memory: to measure again on a healthy setup. NVIDIA gains
      // from MTP with Vulkan too (RTX 4090, code: 79 tok/s with it, 56 without).
      // Linux, RX 9070 XT, Qwen4 16 GB profile (13/42 layers on the CPU, see catalog.ts ROCM):
      // MTP loses everywhere. Vulkan 71.7 -> 62.5 tok/s written, 1244 -> 988 read; ROCm 30.1
      // -> 29.6 written, 1716 -> 1429 read. Drafts accepted 45-51 % (~70 % on the RTX 4090).
      // Same card with the AMD Linux placement (vision on the CPU, --load-mode none, margin
      // AMD_LINUX_FIT_MARGIN_MIB): still a loss, 90.1 -> 81.7 written, 2298 -> 1887 read.
      speculative = mtp && gpuVendor !== "amd" ? "mtp" : "none";
  }
  // llama.cpp b13494 (PR #34486) supports vision + DFlash-2 simultaneously (verified on Muse Glimmer 1.5 at 227 tok/s).
  const vision = settings.vision && !!model.mmproj && existsSync(modelPath(model.mmproj.localName));
  const ctx = settings.contextMode === "manual" ? settings.contextTokens : null;
  const temperature = settings.temperature ?? model.sampling.temp;
  return {
    model,
    exe,
    variant,
    speculative,
    vision,
    visionOnCpu: vision && (settings.visionOnCpu || !!model.forceVisionOnCpu || autoVisionOnCpu(model, gpuVendor, variant, vramTotalMiB)),
    streamingApp,
    streamerActive,
    streamer,
    streamerFallback: streamer && mode === "auto" ? { ctx, temperature } : null,
    streamerFiles: streamerActive && settings.streamerFiles,
    // Recording the graphs once cut the NVIDIA microphone effect in OBS, whose camera cutout also runs
    // on CUDA. OBS Enhanced is the same obs64.exe. Next to it they stay off even with the mode off.
    cudaGraphs: settings.cudaGraphs && !streamerActive && !streamingApp && variant.startsWith("cuda-") && !isOrtaria(model) && !isStrata(model),
    glimmerReady: !glimmerCrashed && model.id in GLIMMER_UBATCH && existsSync(paths.glimmer4090) && existsSync(GLIMMER_EXE),
    ctx: streamer ? Math.min(ctx ?? 65536, 65536) : ctx,
    budgetMiB: settings.contextMode === "budget" && settings.vramBudgetGb > 0 ? Math.round(settings.vramBudgetGb * 1024) : null,
    revision,
    temperature: settings.temperature === null && streamer && speculative === "dflash" ? 0.6 : temperature,
    amdLinux: isAmdLinuxVulkan(gpuVendor, variant),
  };
}

const MIB = 1024 * 1024;
/** Compute buffers at -b 2048 -ub 512 (ub 128 measured 700; ub 512 costs ~300 more). */
const OVERHEAD_MIB = 1000;
/** CUDA context memory --fit does not account for: measured usage ran ~0.5 GiB over the target. */
const FIT_UNACCOUNTED_MIB = 512;
/**
 * AMD + Linux + Vulkan, no draft model: VRAM left free by --fit, in place of the 1 GB system
 * reserve plus FIT_UNACCOUNTED_MIB and the Engram/MTP allowance, which landed on a 1314 MiB
 * margin. RADV holds to --fit's estimate: fdinfo shows the engine ~90 MiB over it after
 * loading and ~170 MiB more at a 58K-token context, with nothing evicted from VRAM.
 * Measured 2026-12-04, RX 9070 XT 16 GB, Ryzen 7 9800X3D, Mesa 26.3, llama.cpp b12977 Vulkan,
 * Qwen4 35B-A3B UD-IQ3_XXS 16 GB profile, 64K q8_0, vision on the CPU, --load-mode none
 * (16K-token prompt, 1500 tokens written, mean of runs 2-3):
 *   margin 1314: 2098 tok/s read, 83.1 written | 1024: 1641 / 86.3 (mmap)
 *   768: 2257 / 88.5 | 640: 2304 / 90.1 | 512: 2382 / 92.6
 * 640 keeps ~0.5 GB for the desktop and apps opened after the model.
 */
export const AMD_LINUX_FIT_MARGIN_MIB = 640;
/** --fit never goes below this context. */
export const MIN_CTX = 16384;
/** Context a MoE model keeps by moving experts to the CPU rather than shrinking it. */
export const MOE_CTX = 65536;
/** Effective MoE offload context for `model` (32K on the 8 GB profile, 64K otherwise). */
export function moeCtxOf(model: Pick<CatalogModel, "moeCtx">): number {
  return model.moeCtx ?? MOE_CTX;
}
/** MoE weights that stay on the GPU when experts move to the CPU (attention, shared experts). */
const MOE_GPU_MIB = 2048;

/** True when the model carries a lazy-mapped per-layer n-gram table (separate --ple or embedded). */
function hasPle(model: Pick<CatalogModel, "ple" | "embeddedPleBytes">): boolean {
  return !!model.ple || !!model.embeddedPleBytes;
}

/** VRAM the weights take: model, plus vision projector and DFlash draft when used.
 *  A `ple` table (Engram, separate or embedded) is excluded: llama.cpp keeps it on SSD/CPU. */
export function weightsMiB(model: CatalogModel, vision: boolean, dflash: boolean): number {
  const mainGpuBytes = Math.max(0, model.main.size - (model.embeddedPleBytes ?? 0));
  const bytes =
    mainGpuBytes +
    (vision && model.mmproj ? model.mmproj.size : 0) +
    (model.lora ? model.lora.size : 0) +
    (dflash && model.dflash ? model.dflash.size : 0);
  return Math.ceil(bytes / MIB);
}

/** Context that fits in a VRAM budget with every weight on the GPU. */
function gpuOnlyCtx(model: CatalogModel, budgetMiB: number, vision: boolean, dflash: boolean): number {
  const kvMiB = budgetMiB - weightsMiB(model, vision, dflash) - OVERHEAD_MIB;
  return Math.max(0, Math.floor((kvMiB * 1024) / model.kvKiBPerToken / 1024) * 1024);
}

/** True when a MoE model should move experts to the CPU to keep its target context. */
export function moeOffload(model: CatalogModel, budgetMiB: number, vision: boolean, dflash: boolean): boolean {
  return !!model.moe && gpuOnlyCtx(model, budgetMiB, vision, dflash) < moeCtxOf(model);
}

function denseOffloadCtxOf(model: CatalogModel): number {
  return model.denseOffloadCtx ?? 32768;
}

function denseOffload(model: CatalogModel, budgetMiB: number, vision: boolean, dflash: boolean): boolean {
  return !!model.denseOffload && gpuOnlyCtx(model, budgetMiB, vision, dflash) < denseOffloadCtxOf(model);
}

/** Context that fits in a VRAM budget. An estimate: llama.cpp --fit decides at launch. */
export function estimateCtx(model: CatalogModel, budgetMiB: number, vision: boolean, dflash: boolean): number {
  if (isOrtaria(model)) return model.ortaria?.ctx ?? 131072;
  if (model.strata) return model.strata.ctx;
  if (basaltEngine.isBasalt(model)) return basaltEngine.basaltEstimateCtx(model, budgetMiB);
  if (denseOffload(model, budgetMiB, vision, dflash)) return denseOffloadCtxOf(model);
  return moeOffload(model, budgetMiB, vision, dflash) ? moeCtxOf(model) : gpuOnlyCtx(model, budgetMiB, vision, dflash);
}

/** Smallest budget that holds the model with the minimum context. */
export function minBudgetMiB(model: CatalogModel, vision: boolean, dflash: boolean): number {
  if (isOrtaria(model) || isStrata(model)) return 14 * 1024;
  if (basaltEngine.isBasalt(model)) return basaltEngine.basaltMinBudgetMiB(model);
  if (model.denseOffload) return Math.max(10 * 1024, (model.minVramGb - 2) * 1024);
  if (model.moe) {
    const projector = vision && model.mmproj ? Math.ceil(model.mmproj.size / MIB) : 0;
    return MOE_GPU_MIB + projector + OVERHEAD_MIB + Math.ceil((moeCtxOf(model) * model.kvKiBPerToken) / 1024);
  }
  return weightsMiB(model, vision, dflash) + OVERHEAD_MIB + Math.ceil((MIN_CTX * model.kvKiBPerToken) / 1024);
}

function isOrtaria(model: Pick<CatalogModel, "engine">): boolean {
  return model.engine === "ortaria";
}

function isStrata(model: Pick<CatalogModel, "engine">): boolean {
  return model.engine === "strata";
}

/** Map a VRAM budget (MiB) to Ortaria's VRAM expert cache count at 128K context.
 *  Measured on RTX 4090 (128K ctx, DS4_M5_VISION_CACHE_MB=0): fixed GPU footprint is
 *  6.96 GiB planned (KV 2.53 + buffers 0.07 + resident 4.36 = 7127 MiB), ~2.58 MiB/expert.
 *  - Explicit user budget (e.g. 18 GiB before launching OBS): uses 8100 MiB overhead -> ~4004 experts (~6.58 GiB free).
 *  - Auto mode (derived from live `freeBefore - 1024 MiB`, which already excludes Jump Desktop / OBS / desktop):
 *    uses 7250 MiB overhead so a clean 24 GB GPU gets ~6050–6200 experts while an active screen-share/OBS
 *    session automatically steps down (e.g. ~5450 experts) to keep >=1.2 GiB free and avoid WDDM throttling. */
export function ortariaExpertsForBudget(
  model: Pick<CatalogModel, "ortaria">,
  budgetMiB: number | null,
  explicitBudget = true,
): number {
  const maxExperts = model.ortaria?.cacheExperts ?? 6200;
  if (budgetMiB === null) return maxExperts;
  const overheadMiB = explicitBudget ? 8100 : 7250;
  return Math.max(1500, Math.min(maxExperts, Math.floor((budgetMiB - overheadMiB) / 2.58)));
}

function buildOrtariaArgs(plan: EnginePlan, cacheExpertsOverride?: number): string[] {
  const { model } = plan;
  const ctx = plan.ctx ?? model.ortaria?.ctx ?? 32768;
  const cacheExperts = cacheExpertsOverride ?? ortariaExpertsForBudget(model, plan.budgetMiB);
  const args = [
    "--cuda",
    "-m", modelPath(model.main.localName),
    "-c", String(ctx),
    "--ssd-streaming",
    "--ssd-streaming-cache-experts", String(cacheExperts),
    "--host", "127.0.0.1",
    "--port", String(ENGINE_PORT),
  ];
  if (plan.vision && model.mmproj && existsSync(modelPath(model.mmproj.localName))) {
    args.push("--vision", modelPath(model.mmproj.localName));
  }
  if (plan.speculative === "mtp") {
    args.push("--mtp", "--mtp-draft", String(model.ortaria?.mtpDraft ?? model.mtpDraftMax ?? 2));
  }
  return args;
}

function buildOrtariaEnv(plan: EnginePlan, baseEnv?: NodeJS.ProcessEnv, fastPrefill = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };
  // Clear inherited DS4_* flags so each launch uses the verified Turbo preset cleanly.
  for (const key of Object.keys(env)) {
    if (key.startsWith("DS4_")) delete env[key];
  }
  const exeDir = dirname(plan.exe);
  const hotlist = existsSync(join(exeDir, "assets", "hotlist.txt"))
    ? join(exeDir, "assets", "hotlist.txt")
    : existsSync(join(exeDir, "hotlist.txt"))
      ? join(exeDir, "hotlist.txt")
      : null;
  Object.assign(env, {
    DS4_CUDA_NO_Q8_F16_CACHE: "1",
    DS4_CUDA_END_STREAM_SYNC: "1",
    DS4_CUDA_MODEL_COPY_CHUNK_MB: "16",
    DS4_M5_SHADOW_SLOTS: "0",
    DS4_M5_SEG_GRAPH: "1",
    DS4_M5_ADAPT_TOTAL: "1200",
    DS4_M5_PREFILL_CHUNK: fastPrefill ? "2048" : "512",
    DS4_M5_LONG_CHUNK: fastPrefill ? "2048" : "512",
    DS4_M5_MTP_DRAFT_VOCAB: "98304",
    DS4_M5_RAM_TIER: "1",
    DS4_M5_SSD_PIN: "1",
    DS4_M5_SSD_CHUNK_KB: "256",
    DS4_M5_SSD_THREADS: "8",
    // Keep 0 MiB persistent VRAM vision cache: streams vision weights on demand (~4.45s OCR)
    // with zero steady-state VRAM cost and ~99% full text speed (92.7 / 96.7 / 113.9 tok/s at 128K).
    DS4_M5_VISION_CACHE_MB: "0",
    ...(plan.vision && plan.visionOnCpu ? { DS4_M5_VISION_CPU: "1" } : {}),
    ...(hotlist ? { DS4_M5_HOTLIST: hotlist } : {}),
  });
  return env;
}

/** Memory given to Strata for one launch. */
interface StrataMemory {
  reserveMiB: number;
  ramKeepGib: number;
  /** Card number of nvidia-smi, or null when the PC has only one. */
  gpu: number | null;
}

function buildStrataArgs(plan: EnginePlan, memory: StrataMemory): string[] {
  const { strata, main } = plan.model;
  if (!strata) throw new Error(`${plan.model.label} n'a pas de réglage Strata`);
  return writeStrataConfig({
    python: plan.exe,
    model: modelPath(main.localName),
    draft: plan.speculative === "mtp" ? modelPath(strata.draft.localName) : null,
    tokenizer: modelPath(strata.tokenizer.localName),
    ctx: plan.ctx ?? strata.ctx,
    reserveMiB: memory.reserveMiB,
    gpu: memory.gpu,
  }, ENGINE_PORT);
}

// Experimental, locally built sm_89 fork of llama.cpp by Ortaria (Glimmer-3090).
const GLIMMER_EXE = join(paths.runtime, "glimmer-72a7e38-sm89", "llama-server.exe");
/**
 * Models it was measured with, and their micro-batch at 128K. Never route other models or --fit to it.
 * RTX 4090, high effort, OBS open, CUDA graphs off, uncensored model, 8 varied requests: 89 tok/s
 * against 67 for llama.cpp b13494 (code only: up to 132 against 91).
 */
const GLIMMER_UBATCH: Record<string, number> = {
  "muse-glimmer-1.5-30b-24": 2048,
  "muse-glimmer-1.5-30b-uncensored-24": 512,
};
const GLIMMER_CTX = 131072;
/**
 * VRAM at 128K beside the weights and projector (draft model, cache, buffers). The uncensored model
 * took ~21.7 GiB with -ub 2048 and vision on the card. Not measured at -ub 512, which takes less.
 */
const GLIMMER_BESIDE_MIB = 4483;
/** Kept free after loading, as for --fit. */
const GLIMMER_KEEP_MIB = 512;

/** Glimmer died by itself once loaded: llama.cpp serves until the next start of Paseo, or it would crash in a loop. */
let glimmerCrashed = false;

export interface GlimmerLaunch {
  ctx: number;
  ubatch: number;
}

/** How the Glimmer engine would serve `plan`, or null when llama.cpp must. */
export function glimmerLaunch(
  plan: EnginePlan,
  gpu: Pick<GpuInfo, "vendor" | "index" | "name"> | null,
  freeMiB: number | null,
): GlimmerLaunch | null {
  const { model } = plan;
  const ubatch = GLIMMER_UBATCH[model.id];
  if (!IS_WINDOWS || !gpu || gpu.vendor !== "nvidia" || gpu.index < 0 || !isRtx4090(gpu.name) || !plan.variant.startsWith("cuda-") ||
      !plan.glimmerReady || ubatch === undefined || plan.speculative !== "dflash" || plan.budgetMiB !== null) return null;
  const ctx = plan.streamerActive ? plan.ctx : plan.ctx ?? GLIMMER_CTX;
  if (freeMiB === null || (ctx !== 65536 && plan.ctx !== null) || ctx === null) return null;
  // 20.5 GB is enough at 64K, except for the larger model with its projector on the card and full batches.
  const enough = ctx === 65536 && (plan.streamerActive || ubatch === 2048);
  const neededMiB = enough ? 20500 : GLIMMER_BESIDE_MIB + weightsMiB(model, visionOnGpu(plan), false) + GLIMMER_KEEP_MIB;
  return freeMiB >= neededMiB ? { ctx, ubatch: plan.streamerActive ? 128 : ubatch } : null;
}

function glimmer4090(plan: EnginePlan, gpu: GpuInfo | null, freeMiB: number | null): GlimmerLaunch | null {
  const launch = glimmerLaunch(plan, gpu, freeMiB);
  return launch && existsSync(GLIMMER_EXE) ? launch : null;
}

/** Engine name shown to the user, for every screen. A new engine only needs its line here. */
export function engineName(model: Pick<CatalogModel, "engine">, glimmer: boolean): string {
  if (isOrtaria(model) || glimmer) return "Ortaria";
  if (isStrata(model)) return "Strata";
  if (basaltEngine.isBasalt(model)) return "Basalt";
  return "llama.cpp";
}

/** Name of the engine that would serve `plan` if it were loaded now, `freeMiB` of VRAM being free. */
export function plannedEngineName(plan: EnginePlan, gpu: GpuInfo | null, freeMiB: number | null): string {
  return engineName(plan.model, glimmer4090(plan, gpu, freeMiB) !== null);
}

export function buildArgs(plan: EnginePlan, marginMiB: number, offload: boolean, glimmer: GlimmerLaunch | null): string[] {
  const kv = plan.model.kvCacheType ?? "q8_0";
  const { model } = plan;
  const isMetal = plan.variant === "metal";
  const args = [
    "-m", wholeFile(model) ?? modelPath(model.main.localName),
    "--host", "127.0.0.1",
    "--port", String(ENGINE_PORT),
    "--alias", model.id,
    "--no-webui",
    "-fa", "on",
    "-ctk", glimmer ? "q4_1" : kv, "-ctv", glimmer ? "q4_1" : kv,
    ...(glimmer ? ["--cache-type-k-swa", "f16", "--cache-type-v-swa", "f16", "--lazy-mode", "off", "--no-context-shift"] : []),
    "-np", "1",
    // Bench 2026-10-17 (Swift IQ4_XS, 34K prompt): ub 512 reads context 20% faster
    // than ub 128 for ~7K less context; ub 1024 adds nothing.
    "-b", "2048", "-ub", glimmer ? String(glimmer.ubatch) : plan.streamer ? "128" : "512",
    // RAM: a model fully on the GPU keeps no mapped copy in RAM (14 GB -> 1 GB). MoE experts
    // left on the CPU are read from the mapped file instead: copied, they counted ~10 GB
    // against Windows' commit limit on a 10 GB card (laptop engine crashed at 2.6 GB free).
    // Keep 4 context checkpoints instead of 32 (~+0.45 GB each on Qwen3.8 hybrids, which
    // pushed a 31 GB PC to the edge after one session), and no extra RAM prompt cache:
    // with one slot the prefix is reused from the live context anyway.
    // AMD + Linux + Vulkan: experts left on the CPU are copied into pinned memory instead
    // (--load-mode none), which the card reads directly for prompts: 1964 -> 2382 tok/s read
    // at the same speed written (92.6, margin 512), for ~2 GB more RAM on a 16 GB card. The lazy Engram
    // table stays on the SSD either way (measured: RAM grows by the pinned experts only).
    // fdinfo counts that pinned memory as GTT: the spill check reads amd-evicted-vram instead.
    // Apple Silicon (Metal): unified memory uses mmap zero-copy (~14 s cold load on M6 24 GB).
    "--load-mode", plan.streamer && plan.variant.startsWith("cuda-") ? "dio" : model.loadMode ?? (isMetal || (model.moe && (offload || plan.ctx !== null) && !plan.amdLinux) ? "mmap" : "none"),
    // Lazy tensors (e.g. Qwen4 per_layer_token_embd Engram, separate --ple or embedded) are
    // automatically mmapped on CPU by llama.cpp b12977 without -ot; passing -ot aborts --fit.
    ...(model.ple && !wholeFile(model) ? ["--ple", modelPath(model.ple.localName)] : []),
    ...(hasPle(model) ? ["--lazy-mode", "on"] : []),
    ...(model.lora ? ["--lora-scaled", `${modelPath(model.lora.localName)}:${model.lora.scale}`] : []),
    ...(model.chatTemplateFile ? ["--chat-template-file", ensureChatTemplate(model.chatTemplateFile)] : []),
    "--ctx-checkpoints", "4",
    "--cache-ram", "0",
    "--no-cache-idle-slots",
    "-t", String(Math.min(8, Math.max(2, Math.floor(cpus().length / 2)))),
    "--jinja",
    "--reasoning", "on",
    "--reasoning-format", model.reasoningFormat ?? "deepseek",
    "--reasoning-budget", "-1",
    "--reasoning-preserve",
    "--temp", String(plan.temperature),
    "--top-p", String(model.sampling.topP),
    "--top-k", String(model.sampling.topK),
    "--min-p", String(model.sampling.minP),
  ];

  if (isMetal) {
    // Apple Silicon unified memory: never offload MoE experts to CPU (frees zero physical RAM
    // and tanks throughput). Keep all layers on Metal and honor fixed 64K / manual context.
    args.push("-ngl", "99");
    if (plan.ctx !== null) {
      args.push("-c", String(plan.ctx), "--fit", "off");
    } else if (model.moe) {
      args.push("-c", String(moeCtxOf(model)), "--fit", "off");
    } else {
      args.push("--fit", "on", "--fit-target", String(marginMiB), "--fit-ctx", String(MIN_CTX));
    }
  } else if (model.denseOffload) {
    // Leave GPU layers unset so --fit can move overflow layers to RAM.
    if (offload || plan.ctx !== null) {
      args.push("-c", String(plan.ctx ?? denseOffloadCtxOf(model)), "--fit", "on", "--fit-target", String(marginMiB));
    } else {
      args.push("--fit", "on", "--fit-target", String(marginMiB), "--fit-ctx", String(MIN_CTX));
    }
  } else if (model.moe && (offload || plan.ctx !== null)) {
    // MoE: the context is fixed and --fit moves expert weights to the CPU until
    // `marginMiB` stays free. Attention stays on the GPU (12 GB card: 101 -> 133 tok/s with MTP).
    args.push("-c", String(plan.ctx ?? moeCtxOf(model)), "--fit", "on", "--fit-target", String(marginMiB));
  } else if (plan.ctx !== null) {
    // -ngl 99 pins every layer on the GPU: a dense model spilled to the CPU runs 5-10x slower.
    args.push("-ngl", "99");
    args.push("-c", String(plan.ctx), "--fit", "off");
  } else {
    // Context left unset: --fit shrinks it until `marginMiB` of VRAM stays free.
    args.push("-ngl", "99");
    args.push("--fit", "on", "--fit-target", String(marginMiB), "--fit-ctx", String(MIN_CTX));
  }

  if (plan.vision && model.mmproj) {
    args.push("--mmproj", modelPath(model.mmproj.localName));
    if (plan.visionOnCpu) args.push("--no-mmproj-offload", "--image-max-tokens", String(CPU_IMAGE_TOKENS));
  } else {
    args.push("--no-mmproj");
  }

  if (plan.speculative === "mtp") {
    args.push("--spec-type", "draft-mtp", "--spec-draft-n-max", String(model.mtpDraftMax ?? 3), "-ctkd", kv, "-ctvd", kv);
  } else if (plan.speculative === "dflash" && model.dflash) {
    args.push(
      "--spec-type", model.dflash.specType ?? "draft-dflash",
      "--spec-draft-n-max", String(model.dflash.draftMax),
      "-md", modelPath(model.dflash.localName),
      "-ngld", "999",
      ...(glimmer ? [] : ["-ctkd", kv, "-ctvd", kv]),
    );
  }
  return args;
}

function pushLog(text: string): void {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    status.logTail.push(line);
  }
  if (status.logTail.length > LOG_LINES) status.logTail.splice(0, status.logTail.length - LOG_LINES);
}

/** Process name in the messages, the file its output goes to, and the page that answers once it is ready. */
function processOf(model: Pick<CatalogModel, "engine">): { name: string; log: string; health: string } {
  if (isOrtaria(model)) return { name: "ds4-server", log: "ds4-server.log", health: "/v1/models" };
  if (isStrata(model)) return { name: "Strata", log: "strata.log", health: "/health" };
  if (basaltEngine.isBasalt(model)) return { name: "Basalt", log: "basalt.log", health: "/health" };
  return { name: "llama-server", log: "llama-server.log", health: "/health" };
}

/** Tries to learn which program holds the engine's port, on a PC too busy to say. */
const OWNER_TRIES = 5;

/** What Strata's launcher answers on /health: `loaded` is false once its engine is gone. */
interface StrataHealth {
  service?: string;
  loaded?: boolean;
}

function parseHealth(text: string): StrataHealth | null {
  try {
    return JSON.parse(text) as StrataHealth | null;
  } catch {
    return null;
  }
}

/** `spawnError`: a process that never started has no exit code. */
async function waitHealthy(proc: ChildProcess, timeoutMs: number, model: CatalogModel, spawnError: () => Error | null): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const { name, health } = processOf(model);
  const url = `http://127.0.0.1:${ENGINE_PORT}${health}`;
  let unknown = 0;
  while (Date.now() < deadline) {
    const failure = spawnError();
    if (failure) throw failure;
    if (proc.exitCode !== null) throw new Error(`${name} s'est arrêté (code ${proc.exitCode})`);
    const answer = await fetch(url).then((res) => (res.ok ? res.text() : null)).catch(() => null); // Not listening yet.
    if (answer !== null) {
      // Another program on that port answers just as well, and would get the key and the conversations.
      const taken = `Le port ${ENGINE_PORT} est déjà utilisé par un autre programme : ferme-le, puis relance le modèle.`;
      const owners = await portOwners(ENGINE_PORT);
      if (owners.length > 0 && !owners.includes(proc.pid!)) throw new Error(taken);
      // Linux and macOS: lsof may not be installed, the answer is trusted.
      if (owners.length > 0 || !IS_WINDOWS) {
        if (!isStrata(model)) return;
        const strata = parseHealth(answer);
        if (strata?.service !== "strata") throw new Error(taken);
        if (strata.loaded === true) return;
      } else if (++unknown >= OWNER_TRIES) {
        throw new Error(`Impossible de vérifier quel programme répond sur le port ${ENGINE_PORT}. Relance le modèle ; si cela continue, redémarre le PC.`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Le modèle met trop de temps à charger");
}

async function readContext(ortaria = false, strata = false): Promise<number | null> {
  try {
    if (strata) {
      const res = await fetch(`http://127.0.0.1:${ENGINE_PORT}/health`);
      return ((await res.json()) as { max_context?: number }).max_context || null;
    }
    if (ortaria) {
      const res = await fetch(`http://127.0.0.1:${ENGINE_PORT}/v1/models`);
      const body = (await res.json()) as { data?: Array<{ context_length?: number }> };
      return body.data?.[0]?.context_length ?? null;
    }
    const res = await fetch(`http://127.0.0.1:${ENGINE_PORT}/props`, { headers: { authorization: `Bearer ${ENGINE_KEY}` } });
    const props = (await res.json()) as { default_generation_settings?: { n_ctx?: number } };
    return props.default_generation_settings?.n_ctx ?? null;
  } catch {
    return null;
  }
}

/** Kept free in Windows' virtual memory for the agent, browser and system. */
const VM_SAFETY_MIB = 3072;
/** VRAM given up on the automatic retry after a memory crash. */
const RETRY_STEP_MIB = 2048;
const MEMORY_ERROR = /mem_buffer != NULL|out of memory|cudaMalloc failed|failed to allocate|allocation failed|OutOf(Device|Host)Memory|OutOfMemory|Insufficient Memory/i;
/** 0xC0000409: abort raised by GGML_ASSERT when a host allocation fails. */
const MEMORY_EXIT_CODES = new Set([3221226505]);
/**
 * --fit's estimate depends on driver and CUDA version: on an RTX 5080 Laptop it
 * left 1 GB more free than asked (21K context instead of ~40K). When at least this
 * much is left over after loading, relaunch once with the margin corrected.
 */
const CALIBRATE_MIN_MIB = 768;
/** Part of the leftover kept anyway: some buffers are only allocated on the first request. */
const CALIBRATE_KEEP_MIB = 384;
/**
 * --fit misses by about 1 GB at most. A larger correction means the measure was wrong
 * (model split over two cards: the correction grew to 25 GB): it is never applied.
 */
const CALIBRATE_MAX_MIB = 3072;
/**
 * Below this an agent can't finish a real task (Tetris bench: no file written at 16-22K).
 * Vision on the card stays the default even then (RTX 5080 16 GB driving the screen: 30K
 * with it, 55K without): the status only points to the CPU option.
 */
const VISION_MIN_CTX = 32768;
/**
 * Image size cap with the projector on the CPU (Swift IQ3, Ryzen 9800X3D): a 2398x1600
 * screenshot took 51 s at its full 3776 tokens, 8 s at 1024 and still read well.
 */
const CPU_IMAGE_TOKENS = 1024;

/** Projector on the card: what the VRAM maths must count. */
export function visionOnGpu(plan: Pick<EnginePlan, "vision" | "visionOnCpu">): boolean {
  return plan.vision && !plan.visionOnCpu;
}

function calibrationKey(plan: EnginePlan, gpuName: string): string {
  // --fit misses by a different amount on each engine (CUDA keys predate Vulkan).
  const engine = plan.variant === "vulkan" ? ["vulkan"] : isRocm(plan.variant) ? ["rocm"] : [];
  return [gpuName, plan.model.id, visionOnGpu(plan) ? "vision" : "texte", plan.speculative, ...engine].join("|");
}

function readCalibration(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(paths.calibration, "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}

function storedAdjust(key: string): number {
  const adjustMiB = readCalibration()[key] ?? 0;
  return adjustMiB > 0 && adjustMiB <= CALIBRATE_MAX_MIB ? adjustMiB : 0;
}

function saveCalibration(key: string, adjustMiB: number): void {
  const all = readCalibration();
  if (adjustMiB > 0) all[key] = adjustMiB;
  else delete all[key];
  try {
    writeFileSync(paths.calibration, JSON.stringify(all, null, 2));
  } catch {
    // Only an optimisation.
  }
}

interface Pin {
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** Vulkan: calibration key set when the engine dies inside the graphics driver. */
  crashKey?: string;
}

/** 0xC0000005: access violation. With Vulkan, a shader the graphics driver can't take. */
const DRIVER_CRASH_CODE = 3221225477;
/** Shared memory above this after loading: the driver kept part of the model off the card. */
const SHARED_SPILL_MIB = 1536;
/** Shared memory of the engine right after its last load (Windows, Vulkan or ROCm), else null. */
let sharedAfterLoadMiB: number | null = null;
/** Any model of the catalog puts far more than this on the card. */
const ROCM_MIN_ON_CARD_MIB = 2048;
/** ROCm engines that died by themselves or stayed on the CPU since Paseo started: Vulkan serves until the next start. */
const rocmDead = new Set<string>();

export function rocmFailed(exe: string): boolean {
  return rocmDead.has(exe);
}

/** Keep the engine on the card detectGpu measured: the other cards stay invisible to it. */
async function pinTo(plan: EnginePlan, gpu: GpuInfo | null): Promise<Pin> {
  if (!gpu) return { args: [] };
  if (isRocm(plan.variant)) {
    // The caller already checked that ROCm reaches this card. One card, no split:
    // HIP gives wrong output across two different chips (llama.cpp #28676).
    const card = await rocmCard(plan.exe, gpu);
    if (!card) return { args: [] };
    if (card.device === "none") return { args: ["--device", "none"] };
    const args = ["--device", card.device, "-sm", "none", "-mg", "0"];
    return card.visible === null ? { args } : { args, env: { ...process.env, HIP_VISIBLE_DEVICES: card.visible } };
  }
  if (plan.variant === "vulkan") {
    const card = await vulkanCard(plan.exe, gpu);
    const env: NodeJS.ProcessEnv = { ...process.env };
    // AMD and Intel drivers on Windows keep "host-visible" VRAM, which the engine asks for
    // first, in shared memory: the whole model can end up there (llama.cpp #12748, #27097).
    if (IS_WINDOWS && gpu.vendor !== "nvidia") env.GGML_VK_DISABLE_HOST_VISIBLE_VIDMEM = "1";
    // Per engine build: the next llama.cpp gets its fast shaders back.
    const crashKey = `${gpu.name}|${basename(dirname(plan.exe))}|sans-coopmat`;
    if (storedAdjust(crashKey) > 0) env.GGML_VK_DISABLE_COOPMAT = "1";
    // Alone in the engine's eyes, the card is its Vulkan0: an integrated chip listed first
    // no longer holds the host buffers, and --fit reserves the vision on the right card.
    if (card.visible !== null) return { args: [], env: { ...env, GGML_VK_VISIBLE_DEVICES: card.visible }, crashKey };
    return { args: card.device ? ["--device", card.device] : [], env, crashKey };
  }
  if (gpu.vendor !== "nvidia" || gpu.index < 0) return { args: [] };
  // PCI_BUS_ID makes CUDA number the cards like nvidia-smi (by default the fastest comes first).
  return { args: [], env: { ...process.env, CUDA_DEVICE_ORDER: "PCI_BUS_ID", CUDA_VISIBLE_DEVICES: String(gpu.index) } };
}

/** Extra VRAM headroom kept free in auto mode when OBS / Streamlabs is running (NVENC + scenes). */
const STREAMING_AUTO_MARGIN_MIB = 2560;
/** Ortaria keeps 1.5 GiB free above OBS's live usage (~2.2–2.5 GiB free total) to minimize RAM swap on 32 GB PCs. */
const STREAMING_ORTARIA_MARGIN_MIB = 1536;
/** Cap auto context to 64K while OBS/Streamlabs is active so --fit never eats all VRAM (e.g. 373K on Muse 1.5). */
export const STREAMING_MAX_AUTO_CTX = 65536;

// Windows CPU priority does not change the WDDM scheduling class.
// Target the engine only. A driver without this API must still be able to start.
async function lowerGpuPriority(pid: number): Promise<boolean> {
  if (!IS_WINDOWS || !Number.isSafeInteger(pid) || pid <= 0) return false;
  const script = String.raw`$engineId = ${pid}
$ErrorActionPreference = 'Stop'
$engine = Get-Process -Id $engineId
if ($engine.ProcessName -notin 'llama-server','ds4-server','strata-nemochonk') {throw 'Unexpected process'}
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class GpuSchedule {
 [DllImport("gdi32.dll")] public static extern int D3DKMTSetProcessSchedulingPriorityClass(IntPtr h,int priority);
 [DllImport("gdi32.dll")] public static extern int D3DKMTGetProcessSchedulingPriorityClass(IntPtr h,out int priority);
}
"@
[int]$priority=0
$handle=$engine.Handle
if ([GpuSchedule]::D3DKMTGetProcessSchedulingPriorityClass($handle,[ref]$priority) -ne 0) {throw 'Query failed'}
if ($priority -gt 1 -and [GpuSchedule]::D3DKMTSetProcessSchedulingPriorityClass($handle,1) -ne 0) {throw 'Set failed'}
if ([GpuSchedule]::D3DKMTGetProcessSchedulingPriorityClass($handle,[ref]$priority) -ne 0 -or $priority -gt 1) {throw 'Verification failed'}
Write-Output $priority
`;
  try {
    const { stdout } = await execCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 8000 });
    return /^[01]$/.test(stdout.trim());
  } catch {
    return false;
  }
}

/**
 * Start llama-server once and wait for it to be ready, on the card `pin` selects.
 * `calibrationKey` is dropped if it later dies for lack of memory.
 */
async function launch(
  plan: EnginePlan,
  marginMiB: number,
  freeBefore: number | null,
  offload: boolean,
  pin: Pin,
  calibrationKey: string,
  superseded: () => boolean,
  ortariaExpertsOverride?: number,
  lowPriority = false,
  glimmer: GlimmerLaunch | null = null,
  fastPrefill = false,
  strata: StrataMemory | null = null,
  basalt: basaltEngine.BasaltLaunch | null = null,
): Promise<"ok" | "memory" | "error"> {
  const ortaria = isOrtaria(plan.model);
  const processInfo = processOf(plan.model);
  const exe = glimmer ? GLIMMER_EXE : plan.exe;
  let strataArgs: string[] = [];
  try {
    if (strata) strataArgs = buildStrataArgs(plan, strata);
  } catch (error) {
    // Its files could not be written (disk full, folder locked).
    status.state = "error";
    status.error = `Strata n'a pas pu être préparé : ${error instanceof Error ? error.message : String(error)}`;
    return "error";
  }
  const args = basalt ? basalt.args : strata ? strataArgs : ortaria ? buildOrtariaArgs(plan, ortariaExpertsOverride) : [...buildArgs(plan, marginMiB, offload, glimmer), ...pin.args];
  let spawnEnv = basalt ? basalt.env : strata ? strataEnv(ENGINE_KEY, strata.ramKeepGib) : ortaria ? buildOrtariaEnv(plan, pin.env, fastPrefill) : glimmer ? {
    ...pin.env, LLAMA_P11_L1: "1", LLAMA_P11_L2: "2", LLAMA_P11_L3: "0",
    LLAMA_P11_L5: "1", LLAMA_P11_FAST_TOPP: "1", LLAMA_P12_R: "0",
  } : pin.env;
  if (plan.streamer) {
    if (ortaria && spawnEnv) {
      spawnEnv.DS4_M5_VISION_NO_WARMUP = "1";
      spawnEnv.DS4_CUDA_MODEL_COPY_CHUNK_MB = "8";
      // The RAM tier needs ~25 GiB with 5000 experts. Preserve room for OBS.
      if (freemem() < 28 * 1024 ** 3) {
        spawnEnv.DS4_M5_RAM_TIER = "0";
        status.notice = "Mode streamer : experts à la demande sur SSD pour préserver la RAM. Première réponse plus lente.";
      }
    }
    if (!ortaria && !strata && plan.variant.startsWith("cuda-")) {
      args.push("--no-warmup");
    }
  }
  if (!ortaria && !strata && !basalt && !plan.cudaGraphs && plan.variant.startsWith("cuda-")) {
    spawnEnv = { ...(spawnEnv ?? process.env), GGML_CUDA_DISABLE_GRAPHS: "1" };
  }
  const logName = processInfo.log;
  const log = createWriteStream(join(paths.logs, logName), { flags: "w" });
  // The key stays out of the log, which users send along with their questions.
  log.write(`"${exe}" ${args.join(" ")}\n`);
  const pinned = Object.entries(spawnEnv ?? {}).filter(([name]) => /^(GGML_VK_|GGML_CUDA_DISABLE_GRAPHS$|CUDA_VISIBLE_DEVICES$|CUDA_DEVICE_ORDER$|HIP_VISIBLE_DEVICES$|STRATA_RAM_KEEP_GIB$|DS4_)/.test(name));
  log.write(`${pinned.map(([name, value]) => `${name}=${value}`).join(" ")}\n\n`);
  sharedAfterLoadMiB = null;
  let proc: ChildProcess;
  let spawnError: Error | null = null;
  const notStarted = (error: unknown) => new Error(`${processInfo.name} n'a pas pu démarrer : ${error instanceof Error ? error.message : String(error)}`);
  try {
    proc = spawnProcess(exe, ortaria || strata || basalt ? args : [...args, "--api-key", ENGINE_KEY], {
      cwd: strata ? strataAppDir(exe) : dirname(exe),
      stdio: "pipe",
      windowsHide: true,
      env: spawnEnv,
    });
  } catch (error) {
    if (basalt) {
      log.end();
      throw error; // loadBasalt() tells a program Windows refuses from one that fails.
    }
    status.state = "error";
    status.error = notStarted(error).message;
    log.end(`${status.error}\n`);
    return "error";
  }
  // Without a listener, a failed spawn would take Paseo down with it.
  proc.on("error", (error) => {
    if (proc.pid !== undefined) return; // It runs: a signal that could not be sent, "exit" tells the rest.
    spawnError = notStarted(error);
    log.end(`${spawnError.message}\n`);
    // No "exit" will come: nothing to stop or to wait for.
    if (child === proc) child = null;
  });
  child = proc;
  basalt?.started(proc);
  if (lowPriority && proc.pid) {
    try {
      setPriority(proc.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      // Best-effort only: some sandboxed environments disallow changing priority.
    }
  }
  try {
    writeFileSync(paths.state, JSON.stringify({ enginePid: proc.pid, ...(basalt ? { basaltTree: [proc.pid] } : {}) }));
  } catch (error) {
    // Without its number on disk, nothing would stop this process after a restart of Paseo.
    if (!superseded()) {
      status.state = "error";
      status.error = `${processInfo.name} a été arrêté : son numéro n'a pas pu être enregistré (${error instanceof Error ? error.message : String(error)})`;
    }
    await terminate(proc);
    if (child === proc) child = null;
    log.end();
    return "error";
  }
  let memoryFailure = false;
  for (const stream of [proc.stdout, proc.stderr]) {
    stream?.on("data", (chunk: Buffer) => {
      log.write(chunk);
      const text = chunk.toString("utf8");
      // CUDA, Vulkan (vk::Result), then Metal wording.
      if (MEMORY_ERROR.test(text)) memoryFailure = true;
      if (basalt) basalt.output = (basalt.output + text).slice(-65_536);
      pushLog(text);
    });
  }
  proc.on("exit", (code) => {
    log.end();
    if (code !== null && MEMORY_EXIT_CODES.has(code)) memoryFailure = true;
    if (strata) {
      const engineLog = strataEngineLog();
      if (MEMORY_ERROR.test(engineLog)) memoryFailure = true;
      pushLog(engineLog.slice(-4000));
    }
    if (code === DRIVER_CRASH_CODE && pin.crashKey) saveCalibration(pin.crashKey, 1);
    if (child !== proc) return;
    child = null;
    status.engineName = null;
    if (glimmer && status.state === "ready") glimmerCrashed = true;
    // Died without being asked to, and not for lack of memory: this ROCm build and this PC don't get along.
    if (isRocm(plan.variant) && !memoryFailure) rocmDead.add(plan.exe);
    // Out of memory on a request: the calibrated margin was too tight for this PC.
    if (status.state === "ready" && memoryFailure && calibrationKey) saveCalibration(calibrationKey, 0);
    // Cut short for another load: that one owns the status now, this is not an error.
    if (superseded()) return;
    if (basalt) {
      lastBasaltExit = code;
      if (status.state === "ready") basaltEngine.noteBasaltFailure(plan.model.id, basaltEngine.basaltFailure(basalt.output, code));
    }
    if (status.state !== "stopped") {
      const lost = strata && status.state === "ready";
      status.state = "error";
      status.error = `${processInfo.name} s'est arrêté (code ${code}). Voir ${join(paths.logs, logName)}`;
      // The launcher itself died: same single reload, same limit, as when its engine does (stopDeadStrata).
      if (lost && current) strataLost?.(current);
    }
  });

  try {
    const lowerPriority = async () => {
      if (!plan.streamer || !proc.pid) return;
      const gpuPid = strata ? await strataEnginePid(proc.pid) : proc.pid;
      const lowered = gpuPid !== null && (await lowerGpuPriority(gpuPid));
      if (child === proc && !superseded()) {
        log.write(lowered ? "WDDM priority below normal or idle\n" : "WDDM priority unavailable\n");
        if (!lowered) status.notice = "Mode streamer : priorité GPU indisponible. Priorité CPU réduite demandée.";
      }
    };
    // Strata: the process on the card is the launcher's child, there for sure once it answers.
    if (!strata) await lowerPriority();
    const basaltCtx = basalt ? await basalt.ready(proc, 15 * 60_000) : null;
    if (!basalt) await waitHealthy(proc, 15 * 60_000, plan.model, () => spawnError);
    if (strata) await lowerPriority();
    status.ctx = basaltCtx ?? (await readContext(ortaria, !!strata)) ?? plan.ctx ?? plan.model.strata?.ctx ?? (ortaria ? (plan.model.ortaria?.ctx ?? 32768) : null);
    const freeAfter = (await detectGpu())?.vramFreeMiB ?? null;
    status.vramUsedMiB = freeBefore !== null && freeAfter !== null ? freeBefore - freeAfter : null;
    if ((plan.variant === "vulkan" || isRocm(plan.variant)) && proc.pid) {
      const used = await processGpuMemory(proc.pid);
      if (used) {
        // Linux amdgpu: only what was meant for VRAM and sits elsewhere is a spill. GTT also
        // holds the experts --load-mode none pins on purpose for the CPU (AMD + Linux): on a
        // kernel without amd-evicted-vram, GTT can't tell them apart, so no spill is assumed.
        sharedAfterLoadMiB = used.evictedMiB ?? (plan.amdLinux ? null : used.sharedMiB);
        log.write(
          `[capet-local] Mémoire après chargement : ${used.dedicatedMiB} Mio sur la carte, ${used.sharedMiB} Mio en mémoire partagée` +
            (used.evictedMiB !== undefined ? ` (dont ${used.evictedMiB} Mio sortis de la carte)` : "") +
            "\n",
        );
        // ROCm that put next to nothing on the card runs on the CPU, and says so nowhere.
        if (isRocm(plan.variant) && used.dedicatedMiB < ROCM_MIN_ON_CARD_MIB && !pin.args.includes("none")) {
          rocmDead.add(plan.exe);
          throw new Error("Le moteur ROCm n'a rien chargé sur la carte graphique");
        }
      }
    }
    if (!superseded()) {
      status.engineName = engineName(plan.model, !!glimmer);
      status.state = "ready";
    }
    if (strata) {
      const watch = setInterval(() => (child === proc ? void checkStrata() : clearInterval(watch)), STRATA_WATCH_MS);
      watch.unref();
    }
    return "ok";
  } catch (error) {
    if (!superseded()) {
      status.state = "error";
      status.error = error instanceof Error ? error.message : String(error);
      const reason = strata && proc.exitCode !== null ? strataFailure() : null;
      if (reason) status.error += ` : ${reason}. Voir ${join(paths.logs, logName)}`;
    }
    if (child === proc) {
      child = null;
      await terminate(proc);
    }
    return memoryFailure ? "memory" : "error";
  }
}

const STRATA_WATCH_MS = 3000;
let strataLost: ((plan: EnginePlan) => void) | null = null;
let strataCheck: Promise<void> | null = null;

/** `listener` is called once Strata's engine or its launcher died, with nothing left running: up to it to load again. */
export function onStrataLost(listener: (plan: EnginePlan) => void): void {
  strataLost = listener;
}

/**
 * Strata's launcher stays up when its engine dies, and says so in /health. It must not start the
 * engine again by itself, with the RAM figures of the first launch (NEVER_RELOAD_MIB): it goes too.
 */
export function checkStrata(): Promise<void> {
  return (strataCheck ??= stopDeadStrata().finally(() => (strataCheck = null)));
}

async function stopDeadStrata(): Promise<void> {
  const proc = child;
  const plan = current;
  const mine = generation;
  if (!proc || !plan || !isStrata(plan.model) || !isReady()) return;
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), 5000);
  const answer = await fetch(`http://127.0.0.1:${ENGINE_PORT}/health`, { signal: late.signal })
    .then((res) => res.text())
    .catch(() => "");
  clearTimeout(timer);
  if (parseHealth(answer)?.loaded !== false || child !== proc || !isReady()) return;
  const reason = strataFailure();
  // `child` stays until the process is gone: a load asked for meanwhile waits for it too.
  status.state = "error";
  await terminate(proc);
  if (child === proc) child = null;
  // Stopped or replaced meanwhile. The status is read again: "exit" and stop() change it too.
  if (generation !== mine || engineStatus().state !== "error") return;
  status.engineName = null;
  status.error = `Le moteur Strata s'est arrêté${reason ? ` : ${reason}` : ""}. Voir ${join(paths.logs, processOf(plan.model).log)}`;
  strataLost?.(plan);
}

/** Exit code of the last Basalt launcher that ended by itself. */
let lastBasaltExit: number | null = null;

/** What makes two plans the same engine launch: only what changes how it runs, not the settings revision. */
function planKey(plan: EnginePlan): string {
  const { model, exe, variant, speculative, vision, visionOnCpu, ctx, budgetMiB, temperature } = plan;
  return JSON.stringify([
    model.id, exe, variant, speculative, vision, visionOnCpu, ctx, budgetMiB, temperature,
    plan.streamerActive, plan.streamer, plan.streamerFiles, plan.cudaGraphs, plan.glimmerReady,
  ]);
}

/** Loaded, and loading `plan` would change nothing. */
export function isServing(plan: EnginePlan): boolean {
  return isReady() && requestedKey === planKey(plan);
}

/** The plan object that carries this load: the one already loaded or loading when it is the same launch, else `plan`. */
export function planInUse(plan: EnginePlan): EnginePlan {
  if (isServing(plan) && current) return current;
  return starting && startingPlan && planKey(startingPlan) === planKey(plan) ? startingPlan : plan;
}

/**
 * `plan` asks again for the reinforced profile the loaded engine had to give up: while the VRAM is
 * still too short for it, loading again would only end in the same fallback. Then `plan` takes
 * that fallback at once, and isServing() sees that nothing changes.
 */
export async function keepFallback(plan: EnginePlan): Promise<void> {
  const same = () => isReady() && requestedKey !== askedKey && planKey(plan) === askedKey;
  if (!plan.streamer || !plan.streamerFallback || !same()) return;
  const freeMiB = (await detectGpu())?.vramFreeMiB;
  // The loaded engine leaves first: what it holds counts as free.
  if (freeMiB === undefined || status.vramUsedMiB === null || !same()) return;
  if (freeMiB + status.vramUsedMiB < STREAMER_MIN_FREE_MIB) Object.assign(plan, plan.streamerFallback, { streamer: false });
}

/**
 * Load `plan`. Asked again for the plan already loading, joins that load. Asked for
 * another one meanwhile (model changed while the first still loads), drops the first
 * and loads the new one: the latest choice wins, never silently the older one.
 */
export function start(plan: EnginePlan): Promise<void> {
  // Reapplying settings that change nothing must not evict the model or its KV cache.
  if (isServing(plan)) {
    status.appliedRevision = plan.revision;
    return Promise.resolve();
  }
  if (starting && startingPlan && planKey(startingPlan) === planKey(plan)) return starting;
  const previous = starting;
  const mine = ++generation;
  const stopsBefore = stops;
  startingPlan = plan;
  // Cut the load in progress short: its process exits and it sees it was superseded.
  if (previous && child) void terminate(child);
  const run = (previous ?? Promise.resolve())
    .catch(() => {})
    .then(() => load(plan, mine, () => stops !== stopsBefore))
    .then(() => {
      if (plan.standsIn && plan.notice && status.notice !== plan.notice) status.notice = [plan.notice, status.notice].filter(Boolean).join(" ");
    })
    // Cleared before the callers resume: they read isReady() right after.
    .finally(() => {
      if (starting === run) {
        starting = null;
        startingPlan = null;
      }
    });
  starting = run;
  return run;
}

function load(plan: EnginePlan, mine: number, stopped: () => boolean): Promise<void> {
  const superseded = () => mine !== generation;
  return (async () => {
    if (superseded()) throw new Superseded("Chargement remplacé par un autre.");
    const strataBefore = !!current && isStrata(current.model);
    await stop(false, true);
    // Without its job object, the engine of a launcher that died would keep the card and the RAM.
    if (strataBefore) await stopStrataOrphans();
    await basaltEngine.settleBasalt().catch((error: Error) => {
      Object.assign(status, { state: "error", error: error.message });
      throw error;
    });
    if (superseded()) throw new Superseded("Chargement remplacé par un autre.");
    requestedKey = askedKey = planKey(plan);
    current = plan;
    Object.assign(status, {
      state: "starting",
      modelId: plan.model.id,
      engineName: null,
      ctx: plan.ctx,
      speculative: plan.speculative,
      vision: plan.vision,
      vramBudgetMiB: plan.budgetMiB,
      vramUsedMiB: null,
      notice: plan.notice ?? null,
      error: null,
      logTail: [],
      appliedRevision: plan.revision,
    } satisfies RuntimeStatus);

    // No previous engine in this plugin on the first launch. Keep the driver
    // grace period on every swap, restart or superseded load.
    if (!plan.streamer || isOrtaria(plan.model) || mine !== 1) await new Promise((resolve) => setTimeout(resolve, 1500));
    const gpuInfo = await detectGpu();
    // Stopped or replaced meanwhile: the status is no longer this load's to write.
    if (superseded()) throw new Superseded("Chargement remplacé par un autre.");
    const streaming = plan.streamerActive;
    const freeBefore = gpuInfo?.vramFreeMiB ?? null;
    if (plan.streamer && plan.streamerFallback && (freeBefore === null || freeBefore < STREAMER_MIN_FREE_MIB)) {
      // Automatic mode never refuses to load: keep the common settings. Changed in place, so that
      // currentPlan() stays the object the caller holds.
      Object.assign(plan, plan.streamerFallback, { streamer: false });
      requestedKey = planKey(plan);
      status.ctx = plan.ctx;
    }
    if (plan.streamer && (freeBefore === null || freeBefore < STREAMER_MIN_FREE_MIB)) {
      status.state = "error";
      status.error = "Mode streamer : moins de 20 Gio de VRAM disponibles ou mesure impossible. Chargement annulé pour protéger OBS.";
      throw new Error(status.error);
    }
    if (basaltEngine.isBasalt(plan.model)) {
      lastBasaltExit = null;
      await basaltEngine.loadBasalt({
        plan, gpu: gpuInfo, freeMiB: freeBefore, streamingApp: streaming ? (plan.streamingApp ?? basaltEngine.STREAMER_MODE) : null, port: ENGINE_PORT, modelFile: modelPath(plan.model.main.localName), status, superseded, stopped,
        exitCode: () => lastBasaltExit,
        launch: (basalt) => launch(plan, 0, freeBefore, false, { args: [] }, "", superseded, undefined, streaming, null, false, null, basalt),
      });
      if (superseded()) throw new Superseded("Chargement remplacé par un autre.");
      return;
    }
    // What the engine may put in VRAM: the budget, or nearly all free VRAM in auto mode.
    // In streamer mode, reserve 2.5 GiB extra headroom so NVENC and browser sources never stutter.
    const amdTight = plan.amdLinux && plan.speculative === "none";
    const autoMarginMiB = streaming
      ? (isOrtaria(plan.model) ? STREAMING_ORTARIA_MARGIN_MIB : STREAMING_AUTO_MARGIN_MIB)
      : (amdTight ? AMD_LINUX_FIT_MARGIN_MIB : 1024);
    let budgetMiB = plan.budgetMiB ?? (freeBefore !== null ? freeBefore - autoMarginMiB : null);
    let strataRamKeep: number | null = null;
    if (isStrata(plan.model)) {
      // Strata counts from the whole card, and takes what the other programs use off by itself.
      budgetMiB = plan.budgetMiB ?? (gpuInfo ? gpuInfo.vramTotalMiB - strataReserveMiB(streaming) : null);
      const gib = 1024 ** 3;
      // The engine just stopped may still be handing its RAM back.
      for (let tries = 0; ; tries++) {
        strataRamKeep = strataRamKeepGib(totalmem() / gib, freemem() / gib, streaming);
        if (strataRamKeep !== null || tries === 3) break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (superseded()) throw new Superseded("Chargement remplacé par un autre.");
      if (strataRamKeep === null) {
        status.state = "error";
        status.error = strataRamProblem(freemem() / gib, streaming);
        throw new Error(status.error);
      }
    }
    // Under live-streaming pressure, move dense-model vision projector to CPU automatically if GPU VRAM is tight,
    // and cap auto context to 64K so llama.cpp --fit never blows past the OBS headroom (e.g. 373K on Muse 1.5).
    if (streaming && !isOrtaria(plan.model)) {
      if (
        plan.vision &&
        !plan.visionOnCpu &&
        budgetMiB !== null &&
        weightsMiB(plan.model, true, plan.speculative === "dflash") + OVERHEAD_MIB + 1024 > budgetMiB
      ) {
        plan = { ...plan, visionOnCpu: true };
      }
      if (plan.ctx === null && budgetMiB !== null) {
        const est = estimateCtx(plan.model, budgetMiB, visionOnGpu(plan), plan.speculative === "dflash");
        const capped = Math.max(MIN_CTX, Math.min(STREAMING_MAX_AUTO_CTX, est || STREAMING_MAX_AUTO_CTX));
        plan = { ...plan, ctx: capped };
      }
    }
    if (streaming && !status.notice) {
      status.notice = `${plan.streamingApp ? `${plan.streamingApp} détecté` : "Mode streamer"} : priorité réduite demandée. En mode auto, marge VRAM visée de ${isStrata(plan.model) ? "4" : isOrtaria(plan.model) ? "1,5" : "2,5"} Gio.`;
    }
    const minMiB = minBudgetMiB(plan.model, visionOnGpu(plan), plan.speculative === "dflash");

    // Windows reserves virtual memory as large as the VRAM the engine uses. When
    // RAM + paging file can't cover it, lower the budget instead of crashing.
    const vm = await virtualMemory();
    let vmCapped = false;
    if (vm && budgetMiB !== null) {
      const room = vm.limitMiB - vm.usedMiB - VM_SAFETY_MIB;
      if (room < budgetMiB && room >= minMiB) {
        status.notice = `Mémoire de Windows limitée : la carte est utilisée à ${(room / 1024).toFixed(0)} Go au lieu de ${(budgetMiB / 1024).toFixed(0)} Go (contexte un peu réduit).`;
        budgetMiB = room;
        vmCapped = true;
      } else if (room < minMiB) {
        status.notice = "Mémoire de Windows très limitée : fermer quelques applications ou redémarrer le PC aidera.";
      }
    }

    // Automatic context only: give back the VRAM --fit left unused last time on this GPU.
    // Disabled on Metal, Ortaria, and in streamer mode (so live headroom stays intact).
    const isMetal = plan.variant === "metal";
    const calibrate = !isMetal && !isOrtaria(plan.model) && !isStrata(plan.model) && !streaming && plan.ctx === null && budgetMiB !== null && freeBefore !== null && !!gpuInfo;
    const key = gpuInfo ? calibrationKey(plan, gpuInfo.name) : "";
    let adjustMiB = calibrate ? storedAdjust(key) : 0;
    let recalibrated = false;
    let memoryRetried = false;
    const effectiveOrtariaBudget = budgetMiB;
    let ortariaExperts = ortariaExpertsForBudget(plan.model, effectiveOrtariaBudget, plan.budgetMiB !== null);
    // The 2048-token prefill buffer needs ~400 MiB more. Keep the 128K preset,
    // automatic sizing, OBS protection and explicit budgets unchanged.
    let fastPrefill = process.env.CAPET_MISTRAL_4090 === "1" && IS_WINDOWS &&
      !streaming && !plan.streamingApp && gpuInfo?.vendor === "nvidia" && /RTX 4090$/i.test(gpuInfo.name.trim()) &&
      plan.model.id === "mistral5-nemochonk-95b-ortaria-24" && plan.ctx === 65536 &&
      plan.budgetMiB === null && !vmCapped && freeBefore !== null && freeBefore >= 23200 &&
      plan.speculative === "mtp";
    if (fastPrefill) ortariaExperts = Math.min(6000, plan.model.ortaria?.cacheExperts ?? 6000);
    if (plan.streamer && isOrtaria(plan.model)) {
      ortariaExperts = Math.min(5000, ortariaExperts);
      // Large batches caused repeated NVIDIA Audio Effects bypasses on ZOWIE.
      fastPrefill = false;
      status.notice = "Mode streamer : priorité réduite, " + ortariaExperts + " experts en VRAM.";
    }
    const pin = await pinTo(plan, gpuInfo);

    // One automatic retry with less VRAM if the engine dies for lack of memory.
    // Qwen4 (Engram + MTP draft compute) peaks ~550-650 MiB over --fit's projection (measured at 16/12/10/8 GB Windows + WSL2 Linux).
    // DFlash-2 (b13494): --fit logs "failed to measure the memory of the extra model, fitting without it",
    // so we reserve the draft weights + ~512 MiB KV/compute headroom in marginMiB to avoid OOM on first request.
    const dflashUnaccounted = plan.speculative === "dflash" && plan.model.dflash ? Math.ceil(plan.model.dflash.size / MIB) + 512 : 0;
    const fitUnaccounted = (amdTight || isMetal ? 0 : FIT_UNACCOUNTED_MIB + (hasPle(plan.model) ? 650 : 0)) + dflashUnaccounted;
    let glimmer = vmCapped ? null : glimmer4090(plan, gpuInfo, freeBefore);
    for (;;) {
      const marginMiB = budgetMiB !== null && freeBefore !== null ? Math.max(512, freeBefore - budgetMiB + fitUnaccounted - adjustMiB) : 1024;
      const offload = !isMetal && !isStrata(plan.model) && plan.ctx === null && budgetMiB !== null &&
        (moeOffload(plan.model, budgetMiB, visionOnGpu(plan), plan.speculative === "dflash") ||
          denseOffload(plan.model, budgetMiB, visionOnGpu(plan), plan.speculative === "dflash"));
      if (offload && !status.notice) {
        const ctxK = Math.round((plan.model.denseOffload ? denseOffloadCtxOf(plan.model) : moeCtxOf(plan.model)) / 1024);
        status.notice = plan.model.denseOffload
          ? `Certaines couches passent en RAM pour garder ${ctxK}K de contexte. Le processeur peut ralentir la génération.`
          : `Une partie du modèle tourne sur le processeur pour garder ${ctxK}K de contexte (modèle MoE : la vitesse reste bonne).`;
      }
      // OBS can open while the model waits or loads: never record graphs next to it (see makePlan).
      // Changed in place like the fallback above: a plan with graphs is never one of the streaming copies.
      if (plan.cudaGraphs && (await detectStreamingApp())) {
        plan.cudaGraphs = false;
        requestedKey = planKey(plan);
      }
      if (superseded()) throw new Superseded("Chargement remplacé par un autre.");
      // Glimmer runs at the context it was measured with; llama.cpp, after it, at the one of the plan.
      status.ctx = glimmer?.ctx ?? plan.ctx;
      const outcome = await launch(
        glimmer ? { ...plan, ctx: glimmer.ctx } : plan,
        marginMiB,
        freeBefore,
        offload,
        pin,
        calibrate && !glimmer ? key : "",
        superseded,
        isOrtaria(plan.model) ? ortariaExperts : undefined,
        streaming,
        glimmer,
        fastPrefill,
        strataRamKeep !== null ? {
          reserveMiB: gpuInfo && budgetMiB !== null ? Math.max(0, gpuInfo.vramTotalMiB - budgetMiB) : strataReserveMiB(streaming),
          ramKeepGib: strataRamKeep,
          gpu: gpuInfo && gpuInfo.cards > 1 && gpuInfo.index >= 0 ? gpuInfo.index : null,
        } : null,
      );
      if (superseded()) {
        // The next load resets the status and stops whatever this one left running.
        throw new Superseded("Chargement remplacé par un autre.");
      }
      if (outcome === "ok") {
        const leftover = calibrate && !glimmer && budgetMiB !== null && status.vramUsedMiB !== null ? budgetMiB - status.vramUsedMiB : 0;
        // Part of the model off the card looks like VRAM left unused: never calibrate on it.
        const spilled = sharedAfterLoadMiB !== null && sharedAfterLoadMiB >= SHARED_SPILL_MIB;
        if (spilled) {
          status.notice =
            `Le pilote graphique a placé ${((sharedAfterLoadMiB ?? 0) / 1024).toFixed(1)} Go du modèle hors de la mémoire de la carte : ` +
            "les réponses seront très lentes. Fermer les applications qui utilisent la carte ou réduire le contexte dans IA locale peut aider.";
        } else if (pin.env?.GGML_VK_DISABLE_COOPMAT && !status.notice) {
          status.notice =
            "Le pilote graphique a fait planter le moteur : il tourne en mode compatible, plus lent. Mettre à jour le pilote de la carte peut régler le problème.";
        }
        if (!recalibrated && !spilled && leftover >= CALIBRATE_MIN_MIB && adjustMiB + leftover - CALIBRATE_KEEP_MIB <= CALIBRATE_MAX_MIB) {
          recalibrated = true;
          adjustMiB += leftover - CALIBRATE_KEEP_MIB;
          saveCalibration(key, adjustMiB);
          status.state = "starting";
          await stop(false, true);
          if (superseded()) throw new Superseded("Chargement remplacé par un autre.");
          status.state = "starting";
          await new Promise((resolve) => setTimeout(resolve, 1500));
          continue;
        }
        if (visionOnGpu(plan) && status.ctx !== null && status.ctx < VISION_MIN_CTX && !status.notice) {
          status.notice =
            `La vision prend environ 1 Go sur la carte : il reste ${Math.round(status.ctx / 1024)}K de contexte, ` +
            "juste pour les longues tâches. Pour en avoir plus : « Vision sur le processeur » (images beaucoup plus lentes) " +
            "ou couper la vision, dans IA locale.";
        }
        return;
      }
      if (glimmer) {
        // The fork did not start: the regular llama.cpp takes over, once the driver gave the VRAM back.
        glimmer = null;
        status.notice ??= "Le moteur Ortaria n'a pas démarré : llama.cpp a pris le relais, avec le contexte prévu pour lui.";
        status.state = "starting";
        status.error = null;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      if (outcome === "memory" && adjustMiB > 0) {
        // The corrected margin was too tight: back to --fit's own estimate.
        adjustMiB = 0;
        recalibrated = true;
        saveCalibration(key, 0);
        status.state = "starting";
        status.error = null;
        continue;
      }
      if (outcome === "memory" && isOrtaria(plan.model) && ortariaExperts > 1500) {
        fastPrefill = false;
        ortariaExperts = Math.max(1500, ortariaExperts - 400);
        status.notice = `VRAM juste pour Ortaria : passage automatique à ${ortariaExperts} experts en VRAM pour garder le contexte demandé.`;
        status.error = null;
        status.state = "starting";
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      if (outcome === "memory" && !isOrtaria(plan.model) && !memoryRetried && budgetMiB !== null && budgetMiB - RETRY_STEP_MIB >= minMiB) {
        memoryRetried = true;
        budgetMiB -= RETRY_STEP_MIB;
        status.notice = `Mémoire limitée : relancé automatiquement avec ${(budgetMiB / 1024).toFixed(0)} Go de VRAM.`;
        status.state = "starting";
        status.error = null;
        continue;
      }
      if (isStrata(plan.model)) dropStrataTokenizer();
      if (outcome === "memory") {
        status.error = "Pas assez de mémoire pour charger ce modèle. Ferme quelques applications, redémarre l'ordinateur, ou choisis un modèle plus petit.";
      }
      await stop(true);
      throw new Error(status.error ?? "Le moteur n'a pas démarré");
    }
  })();
}

/** Invalidate queued loads and retries while keeping the next start serialized. */
export function cancelPendingStart(): void {
  generation++;
  startingPlan = null;
}

/** Stops asked for from outside a load. Only Basalt's loads look at it. */
let stops = 0;

export async function stop(keepError = false, fromLoad = keepError): Promise<void> {
  if (!fromLoad) {
    stops++;
    // Asked again after this, the same Basalt plan is a new load, not the one being stopped.
    if (basaltEngine.isBasalt(startingPlan?.model)) startingPlan = null;
  }
  const proc = child;
  child = null;
  status.engineName = null;
  if (!keepError) {
    status.state = "stopped";
    status.error = null;
  }
  if (proc) await terminate(proc);
}

/** Loaded and not about to be replaced: a load in progress may still restart the engine. */
export function isReady(): boolean {
  return status.state === "ready" && child !== null && starting === null;
}

/** Strata's engines of our runtime folder whose launcher is gone (its number may be another program's since). */
async function stopStrataOrphans(): Promise<void> {
  if (!IS_WINDOWS) return;
  const root = `${paths.runtime}\\`.replaceAll("'", "''");
  const script =
    `Get-CimInstance Win32_Process -Filter "Name='strata-nemochonk.exe'" | ` +
    `Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${root}', [StringComparison]::OrdinalIgnoreCase) } | ` +
    "ForEach-Object { $launcher = Get-CimInstance Win32_Process -Filter \"ProcessId=$($_.ParentProcessId)\"; " +
    "if (-not $launcher -or $launcher.CreationDate -gt $_.CreationDate) { Stop-Process -Id $_.ProcessId -Force } }";
  await execCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 15_000 }).catch(() => {});
}

/** Programs the plugin starts as an engine. */
const ENGINE_PROGRAMS = ["llama-server.exe", "ds4-server.exe", "python.exe"];

/** Is `exe` one of our engines, inside our runtime folder (not in a neighbour like « runtime-backup »)? */
export function isOwnEngine(exe: string): boolean {
  const path = exe.trim().toLowerCase();
  return path.startsWith(`${paths.runtime.toLowerCase()}\\`) && ENGINE_PROGRAMS.includes(path.slice(path.lastIndexOf("\\") + 1));
}

/**
 * Kill a llama-server this plugin started before a daemon restart. Only the
 * PID we recorded, and only if it still runs our runtime: never touch other
 * llama-server instances on the machine.
 */
export async function killOrphan(): Promise<void> {
  await basaltEngine.killBasaltOrphan();
  if (!existsSync(paths.state)) return;
  let pid: number | undefined;
  try {
    pid = (JSON.parse(readFileSync(paths.state, "utf8")) as { enginePid?: number }).enginePid;
  } catch {
    return;
  }
  if (!pid) return;
  try {
    if (IS_WINDOWS) {
      const { stdout } = await execCommand(
        "powershell.exe",
        ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ExecutablePath`],
        { timeout: 15_000 },
      );
      if (isOwnEngine(stdout)) {
        await execCommand("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 15_000 });
      }
      await stopStrataOrphans();
    } else {
      // Full command line; it starts with the engine's path.
      const { stdout } = await execCommand("ps", ["-p", String(pid), "-o", "command="], { timeout: 15_000 });
      if (stdout.trim().startsWith(`${paths.runtime}/`)) process.kill(pid, "SIGKILL");
    }
  } catch {
    // Already gone.
  }
}
