import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { StreamerModeSchema, type Speculative } from "./settings";
import type { StreamerStatus } from "./streamer";

export type GpuVendor = "nvidia" | "amd" | "intel" | "apple" | "other";

export interface GpuInfo {
  /** NVIDIA runs the CUDA engine, a Mac the Metal one, every other vendor the Vulkan one. */
  vendor: GpuVendor;
  /** nvidia-smi index (PCI bus order), -1 for other vendors: the engine runs on this card only. */
  index: number;
  /** Graphics cards in the PC. */
  cards: number;
  name: string;
  /** On a Mac: the share of RAM macOS lets the GPU use. */
  vramTotalMiB: number;
  /** Used by every program (the driver also reserves a few hundred MiB, so used + free < total). */
  vramUsedMiB: number;
  vramFreeMiB: number;
  /** CUDA compute capability, 0 for other vendors. */
  computeCap: number;
  /** Major NVIDIA driver version (e.g. 621 for 621.01), undefined for other vendors. */
  driverMajor?: number;
  /** Whole NVIDIA driver version ("580.65", "580.65.06" on Linux). */
  driverVersion?: string;
  /** PCI device id of the chip (0x7550 for an RX 9070 XT), 0 when unknown. */
  deviceId: number;
}

export interface Progress {
  label: string;
  done: number;
  total: number;
  state: "running" | "done" | "error";
  error?: string;
}

/** recommended: the single best model for this card; compatible: fits comfortably;
 *  tight: fits with a reduced context; too_big: does not fit. */
export type ModelTier = "recommended" | "compatible" | "tight" | "too_big";

export interface ModelStatus {
  id: string;
  label: string;
  /** e.g. "ByteShape · Qwen3.8 27B · IQ4_XS 3,84 bpw" */
  technical: string;
  /** Hugging Face repo of the main weights. */
  repo: string;
  description: string;
  sizeBytes: number;
  tier: ModelTier;
  /** True when the PC lacks the system RAM required for this model (e.g. < 32 GB for 8 GB VRAM MoE). */
  ramTooLow?: boolean;
  /** Engine that would serve this model if it were loaded now: "llama.cpp", "Ortaria"… */
  engineName: string;
  /** Served by an engine of its own (ds4-server), which llama.cpp's options don't reach. */
  ownEngine: boolean;
  installed: boolean;
  deleteOnly?: boolean; // On the disk, but this card can no longer run it.
  download: Progress | null;
  /** Most tokens of thinking per effort level when the limit is on, null when this model's engine has no limit. */
  reasoningCaps: { effort: string; tokens: number }[] | null;
  features: { mtp: boolean; dflash: boolean; dflashLabel?: "DFlash" | "DFlash-2"; vision: boolean; forceVisionOnCpu?: boolean; visionInRam?: boolean };
  /** Smallest VRAM budget (MiB) that holds this model with the current vision/DFlash choice and a 16K context. */
  minBudgetMiB: number;
  /**
   * Smallest whole-GB budget that gives this model a usable context (32K) on this card,
   * its bare minimum when the card can't do better, null when it does not fit at all.
   */
  comfortBudgetGb: number | null;
  /** Disk space deleting this model gives back (a projector shared with another model stays). */
  freesBytes: number;
  dflashInstalled: boolean;
  dflashActive: boolean;
  dflashDownload: Progress | null;
  /** Non-null when an installed GGUF has an older built-in MTP that can be patched in place. */
  mtpUpdateBytes?: number | null;
  mtpUpdate?: Progress | null;
}

export interface McpStatus {
  id: string;
  label: string;
  description: string;
  tokens: number;
  enabledByDefault: boolean;
  requires: string | null;
  available: boolean;
}

export type EngineState = "stopped" | "starting" | "ready" | "error";

export interface EngineStatus {
  paused: boolean;
  state: EngineState;
  modelId: string | null;
  /** Engine really running (llama.cpp after a fallback), null while none is ready. */
  engineName: string | null;
  ctx: number | null;
  speculative: Exclude<Speculative, "auto"> | null;
  vision: boolean;
  /** Budget the engine was started with, null outside budget mode. */
  vramBudgetMiB: number | null;
  /** Measured: free VRAM before loading minus free VRAM after. */
  vramUsedMiB: number | null;
  /** Something the plugin adjusted on its own (shown as information, no action needed). */
  notice: string | null;
  error: string | null;
  logTail: string[];
  /** Settings revision the running engine and agent configs were built from. */
  appliedRevision: string | null;
}

export interface Status {
  paused: boolean;
  gpu: GpuInfo | null;
  /** sizeMb: download size of the engine build for this card. */
  /**
   * rocm: what AMD's ROCm engine is for this card. "default": what automatic picks.
   * "option": covered, but Vulkan is the automatic choice. null: not covered.
   */
  runtime: { installed: boolean; label: string; sizeMb: number; download: Progress | null; rocm: "default" | "option" | null };
  omp: { installed: boolean; version: string | null };
  node: boolean;
  models: ModelStatus[];
  /** Model the next start loads: `engine.modelId` keeps the last loaded one. */
  selectedModelId: string | null;
  standInId?: string | null; // Set when the saved choice can't run on this card: what serves instead.
  mcp: McpStatus[];
  engine: EngineStatus;
  streamer: StreamerStatus;
  /** Revision of the saved settings: a screen that holds another one reads them again. */
  settingsRevision: string;
  /** Budget choices (whole GB) for the selected model, with the context each would give. */
  budgetOptions: { gb: number; estCtx: number }[];
  gatewayUrl: string;
  /** Why agents cannot reach the engine (port taken by another program), or null. */
  gatewayError: string | null;
  /** Model calls being served right now: a model swap waits for them. */
  callsInFlight: number;
  /** Version of this plugin. */
  version: string;
  /** A newer installer exists. */
  update: { version: string; url: string } | null;
  /** Tokens an OMP session costs before the first message, without MCPs. */
  agentBaseTokens: number;
  dataDir: string;
  /** Free space on the disk that holds the models, null when unknown. */
  diskFreeBytes: number | null;
}

/** One agent turn: from the prompt being sent to the final answer. */
export interface TurnStats {
  agentId: string;
  workspaceId: string | null;
  outcome: "running" | "completed" | "failed" | "canceled";
  /** Epoch ms, to pick the most recent turn. */
  startedAt: number;
  /** Prompt sent -> final answer (or now, while running). */
  elapsedMs: number;
  /** Prompt sent -> first generated token. */
  firstTokenMs: number | null;
  /** Model calls in the turn (one per tool round-trip). */
  calls: number;
  promptTokens: number;
  cachedTokens: number;
  promptTokS: number | null;
  /** Generated tokens, reasoning included. */
  genTokens: number;
  genTokS: number | null;
  /** Speed of the call in flight, while running. */
  liveTokS: number | null;
  /** Share of speculative (MTP/DFlash) draft tokens the model accepted. */
  draftAcceptance: number | null;
}

export interface AgentStats {
  agentId: string;
  workspaceId: string | null;
  current: TurnStats | null;
  last: TurnStats | null;
  /** Thinking level under "high" on a model we advise to run at "high" or more, else null. */
  weakEffort?: string | null;
}

export const statsRpc = defineRpc({
  name: "local.stats",
  input: z.object({}),
  output: z.custom<{ agents: AgentStats[] }>(),
});

export const statusRpc = defineRpc({
  name: "local.status",
  input: z.object({}),
  output: z.custom<Status>(),
});

export const downloadModelRpc = defineRpc({
  name: "local.download-model",
  input: z.object({ modelId: z.string(), part: z.enum(["model", "dflash", "mtp"]).default("model") }),
  output: z.object({ ok: z.boolean(), message: z.string().optional() }),
});

export const cancelDownloadRpc = defineRpc({
  name: "local.cancel-download",
  input: z.object({ modelId: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

/** Delete a downloaded model's files to free disk space. It can be downloaded again. */
export const deleteModelRpc = defineRpc({
  name: "local.delete-model",
  input: z.object({ modelId: z.string() }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

export const installRuntimeRpc = defineRpc({
  name: "local.install-runtime",
  input: z.object({}),
  output: z.object({ ok: z.boolean(), message: z.string().optional() }),
});

export const applyRpc = defineRpc({
  name: "local.apply",
  input: z.object({}),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

/**
 * toggle flips what the mode asks for now, without reloading. apply reloads the loaded model with
 * the saved settings, after the answers in progress. cancel gives that reload up.
 */
export const StreamerCommandSchema = z.union([
  z.object({ action: z.enum(["toggle", "apply", "cancel"]) }),
  z.object({ mode: StreamerModeSchema }),
]);
export type StreamerCommand = z.infer<typeof StreamerCommandSchema>;

export interface StreamerReply {
  ok: boolean;
  message?: string;
  streamer: StreamerStatus;
}

export const streamerRpc = defineRpc({
  name: "local.streamer",
  input: StreamerCommandSchema,
  output: z.custom<StreamerReply>(),
});

export const stopRpc = defineRpc({
  name: "local.stop",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});
