// Built-in catalog. Later versions fetch an updated copy from the website and
// fall back to this one when offline.

import type { GpuInfo } from "../shared/rpc";
import type { Backend } from "../shared/settings";
import { existsSync } from "node:fs";
import { basaltModels } from "./basalt-catalog";
import { paths } from "./paths";

/** GPU families we run AMD's ROCm engine on (one archive each): discrete RDNA 2, 3 and 4. */
export type RocmFamily = "gfx103X" | "gfx110X" | "gfx120X";

/** Systems lemonade-sdk publishes ROCm builds for. */
export type RocmSystem = "win32" | "linux";

/**
 * Windows: CUDA 12.4 / 13.5 on NVIDIA, ROCm on the AMD cards it covers. Linux: CUDA 12.8 / 13.5,
 * ROCm on request.
 * Vulkan on both for the rest. Metal on Apple Silicon Macs.
 */
export type RuntimeVariant = "cuda-12.4" | "cuda-12.8" | "cuda-13.5" | "vulkan" | "metal" | `rocm-${RocmFamily}`;

export function isRocm(variant: RuntimeVariant): boolean {
  return variant.startsWith("rocm-");
}

/**
 * AMD's own engine (ROCm/HIP) for Windows and Linux, from lemonade-sdk/llamacpp-rocm (MIT):
 * one zip per GPU family that carries the whole ROCm runtime, so the graphics driver is all
 * it needs (Adrenalin on Windows; amdgpu and access to /dev/kfd on Linux, no ROCm package).
 * The official llama.cpp ROCm zip lacks hipblas.dll and silently runs on the CPU.
 *
 * Where it serves, from published measures (none of ours: we have no Radeon):
 * - RX 9000 (gfx120X), by default. A 27B model with its context fills a 16 GB card, and past
 *   ~9 GB on the card the Vulkan driver leaves buffers in shared memory (a tester's RX 9070
 *   XT: 8 tok/s, 18.8 with 60 layers of 65). Stock ROCm: 36-40 tok/s on that card, Vulkan
 *   21-22 when it fits (github.com/lnieuwenhuis/rdna4-27b-inference).
 * - RX 7000 and 6000 (gfx110X, gfx103X), on request only. When the model fits in VRAM Vulkan
 *   writes as fast or faster (RX 7900 XTX: 191 tok/s against 164); ROCm reads prompts faster.
 * - Integrated chips (780M, 890M, 8060S...): never. Vulkan is faster there, and ROCm has
 *   given wrong answers at full speed on them (llamacpp-rocm #123).
 * Every launch checks that ROCm sees the card and loads onto it; Vulkan takes over otherwise.
 *
 * Linux, measured 2026-12-04 on an RX 9070 XT 16 GB (Ryzen 7 9800X3D, Arch Linux kernel 7.3,
 * Mesa RADV 26.3; Qwen4 35B-A3B UD-IQ3_XXS, 64K context, the plugin's own arguments; 16K-token
 * prompt then 1500 tokens written, mean of runs 2 and 3): Vulkan b12977 reads 1244 tok/s and
 * writes 71.7; ROCm b1397 reads 1716 (+38 %) but writes 30.1 (-58 %), MTP or not. Both keep
 * the whole model on the card (fdinfo: 14.7-14.9 GB VRAM, 0.1 GB GTT): RADV does not spill to
 * shared memory as the Windows driver does. An agent writes more than it reads anew (the
 * prompt cache keeps the conversation), so Vulkan stays automatic on Linux, ROCm on request.
 * With the AMD Linux placement of engine.ts (vision on the CPU, --load-mode none, --fit margin
 * AMD_LINUX_FIT_MARGIN_MIB) Vulkan reads 2298 tok/s and writes 90.1, same weights and
 * sampling (perplexity 2.3237 both ways); an agent at work: 1981 read, 87.3 written.
 *
 * b1397 = llama.cpp commit 59b71652 (2026-12-04, includes Qwen4 PR #33626) with ROCm 10.3
 * nightly (carries TheRock #9339 pinned host memory fix). Static checksums from checksums.txt.
 */
export const ROCM = {
  tag: "b1397",
  repo: "lemonade-sdk/llamacpp-rocm",
  /** Archives of that release per system: size (MB) and SHA-256, from its checksums.txt. */
  families: {
    win32: {
      gfx103X: { sizeMb: 512, sha256: "96bc9c174b60ab42bfad78dc7458f6d965b3998e51f9117cf582647f2cb766d3" },
      gfx110X: { sizeMb: 523, sha256: "d48452d495541a7f7aef339fb7eba8addd3ce71ab8497761f0d173c89d282939" },
      gfx120X: { sizeMb: 669, sha256: "d20a025f7d2f0051fe266d50428aa5419cdb6b9564eda8aea540e82fdddcb271" },
    },
    linux: {
      gfx103X: { sizeMb: 1138, sha256: "34a24137f39614b03b811b55c3db67194be93bfc7fc2f10a3db3410fc384406e" },
      gfx110X: { sizeMb: 1122, sha256: "bae1b82940be11642267fb3d723a484e27e43b00d5b1eec2a321efca89f23ed3" },
      gfx120X: { sizeMb: 1187, sha256: "eb23d14dc32ac0944cb94b9ee8f7a26a13e616695db163a2d5f381b6bba7ef38" },
    },
  } satisfies Record<RocmSystem, Record<RocmFamily, { sizeMb: number; sha256: string }>>,
  /** Families where ROCm is the automatic choice, per system. The others get it on request. */
  byDefault: { win32: ["gfx120X"], linux: [] } as Record<RocmSystem, RocmFamily[]>,
  /** Systems with a ROCm build, or null. */
  system(platform: NodeJS.Platform = process.platform): RocmSystem | null {
    return platform === "win32" || platform === "linux" ? platform : null;
  },
  /** Whether automatic picks ROCm for this family on this system. */
  isDefault(family: RocmFamily, platform: NodeJS.Platform = process.platform): boolean {
    const system = ROCM.system(platform);
    return !!system && ROCM.byDefault[system].includes(family);
  },
  /** Size and checksum of the archive for this variant on this system. */
  archive(variant: RuntimeVariant, platform: NodeJS.Platform = process.platform): { sizeMb: number; sha256: string } {
    return ROCM.families[ROCM.system(platform) ?? "win32"][ROCM.family(variant)];
  },
  /**
   * PCI device id of the chip -> family: what decides. An AMD chip that is not listed is
   * not covered (RDNA 1, every integrated chip, a chip newer than this list) and Vulkan
   * serves. From the Linux kernel (amdgpu_drv.c, kfd_device.c), pci.ids and libdrm's amdgpu.ids.
   */
  devices: {
    // RDNA 2 discrete, Navi 21 to 24: RX 6950 XT to 6400, their M and S, Radeon PRO W6000.
    gfx103X: [
      0x73a0, 0x73a1, 0x73a2, 0x73a3, 0x73a5, 0x73a8, 0x73a9, 0x73ab, 0x73ac, 0x73ad, 0x73ae, 0x73af, 0x73bf,
      0x73c0, 0x73c1, 0x73c3, 0x73da, 0x73db, 0x73dc, 0x73dd, 0x73de, 0x73df,
      0x73e0, 0x73e1, 0x73e2, 0x73e3, 0x73e8, 0x73e9, 0x73ea, 0x73eb, 0x73ec, 0x73ed, 0x73ef, 0x73ff,
      0x7420, 0x7421, 0x7422, 0x7423, 0x7424, 0x743f,
    ],
    // RDNA 3 discrete, Navi 31 to 33: RX 7900 to 7600, their M and S, Radeon PRO W7000.
    gfx110X: [
      0x744c, 0x7448, 0x7449, 0x744a, 0x744b, 0x745e, 0x747e, 0x7470, 0x7460, 0x7461,
      0x7480, 0x7483, 0x7489, 0x7499, 0x749f, 0x73f0, 0x7487, 0x748b,
    ],
    // RDNA 4, Navi 48 and 44: RX 9070 XT / 9070 / 9060 XT / 9060 / 9050, Radeon AI PRO R9700 / R9600.
    gfx120X: [0x7550, 0x7551, 0x7590],
  } satisfies Record<RocmFamily, number[]>,
  /**
   * Card name -> family, only when the device id is unknown. Exact models, never ranges:
   * an unknown model stays on Vulkan.
   */
  rules: [
    [/\bradeon rx ?90(50|60|70)(?![0-9])/, "gfx120X"],
    [/\bradeon ai pro r9(600|700)(?![0-9])/, "gfx120X"],
    [/\bradeon rx ?7(300|400|500|600|650|700|800|900)(?![0-9])/, "gfx110X"],
    [/\bradeon pro w7(400|500|600|700|800|900)(?![0-9])/, "gfx110X"],
    [/\bradeon pro v710(?![0-9])/, "gfx110X"],
    [/\bradeon rx ?6(300|400|450|500|550|600|650|700|750|800|850|900|950)(?![0-9])/, "gfx103X"],
    [/\bradeon 6550s(?![0-9a-z])/, "gfx103X"],
    [/\bradeon pro w6(300|400|500|600|800|900)(?![0-9])/, "gfx103X"],
    [/\bradeon pro v620(?![0-9])/, "gfx103X"],
  ] as [RegExp, RocmFamily][],
  /** The family whose archive runs this card, or null. */
  familyFor(gpu: Pick<GpuInfo, "vendor" | "name" | "deviceId">, platform: NodeJS.Platform = process.platform): RocmFamily | null {
    if (!ROCM.system(platform)) return null;
    if (platform === "win32" && existsSync(paths.rocmTest)) return "gfx120X";
    if (gpu.vendor !== "amd") return null;
    if (gpu.deviceId) {
      const known = Object.entries(ROCM.devices).find(([, ids]) => ids.includes(gpu.deviceId));
      return known ? (known[0] as RocmFamily) : null;
    }
    const name = gpu.name.toLowerCase().replace(/\(tm\)|\(r\)|™|®/g, " ").replace(/\s+/g, " ").trim();
    const families = new Set(ROCM.rules.filter(([pattern]) => pattern.test(name)).map(([, family]) => family));
    return families.size === 1 ? [...families][0] : null;
  },
  family(variant: RuntimeVariant): RocmFamily {
    return variant.slice("rocm-".length) as RocmFamily;
  },
  asset(variant: RuntimeVariant, platform: NodeJS.Platform = process.platform): string {
    return `llama-${ROCM.tag}-${platform === "win32" ? "windows" : "ubuntu"}-rocm-${ROCM.family(variant)}-x64.zip`;
  },
};

export interface MtpPatch {
  /** Earlier HF revision whose weights can be patched in place. */
  oldRevision: string;
  /** Expected full-file SHA-256 of the earlier revision. */
  oldSha256: string;
  /** SHA-256 of just the earlier `blk.40.*` MTP byte range (fast detection). */
  oldMtpSha256: string;
  /** SHA-256 of just the updated `blk.40.*` MTP byte range. */
  newMtpSha256: string;
  /** Exact size (bytes) of the `blk.40.*` slice to download and write in place. */
  patchBytes: number;
}

export interface HfFile {
  repo: string;
  file: string;
  revision: string;
  size: number;
  /** SHA-256 of the file (Hugging Face LFS oid): checked after download. */
  sha256: string;
  /** Unique name under the models folder: HF file names collide across repos. */
  localName: string;
  /**
   * Earlier local names of this file, from before its maker replaced it under the same HF
   * name (AtomicChat's refresh of 2026-12-05: same name, same size to the byte, same tensor
   * table, other weights, so only the SHA-256 tells them apart and a file already on the disk
   * is never hashed again). A copy under one of these names is no longer loaded by any entry:
   * it is deleted when this file is downloaded (index.server.ts, dropReplaced), which also
   * frees the room the new one needs.
   */
  replaces?: string[];
  /**
   * Optional in-place MTP patch metadata (Unsloth's 2026-12-07 Qwen4 MTP update): lets users
   * who already downloaded the earlier revision patch only `blk.40.*` (~0.5 GB) instead of
   * re-downloading the full 17-20 GB GGUF.
   */
  mtpPatch?: MtpPatch;
}

export interface CatalogModel {
  id: string;
  label: string;
  /** Maker, base model and quantization, shown under the friendly label. */
  technical: string;
  description: string;
  main: HfFile;
  /**
   * Optional per-layer n-gram embedding table (Engram, e.g. Qwen4-35B-A3B).
   * Passed via --ple with --lazy-mode on: llama.cpp b12977 keeps lazy tensors mmapped on
   * CPU/SSD automatically (0 VRAM, no -ot needed so --fit can still offload MoE experts),
   * and one file is shared across all quants of the same model family on disk.
   */
  ple?: HfFile;
  /**
   * Size (bytes) of a per-layer n-gram table embedded inside `main` (monolithic Qwen4 GGUFs
   * like AtomicChat's). Stays on CPU/SSD via --lazy-mode on and is excluded from GPU VRAM maths.
   * Read from the GGUF header: byte size of the `per_layer_token_embd.weight` tensor
   * (128 x 160003584 values; Q4_1 = 20 bytes per 32 values, Q4_0 = 18).
   */
  embeddedPleBytes?: number;
  /** Local name of an earlier download that holds `main` and `ple` in one file, same weights: still served as it is. */
  wholeName?: string;
  mmproj?: HfFile;
  /** Optional LoRA adapter applied via `--lora-scaled` (e.g. AtomicChat 102 MB uncensored LoRA on Mac 24 GB). */
  lora?: HfFile & { scale: number };
  /** DFlash / DFlash-2 draft model (compatible with vision since llama.cpp PR #34486 / b13494). */
  dflash?: HfFile & { draftMax: number; specType?: "draft-dflash" | "draft-dflash2"; defaultOn?: boolean };
  /** Allow --fit to spill dense layers to RAM with mmap. */
  denseOffload?: boolean;
  /** Target context when dense layers spill to RAM (default 32768). */
  denseOffloadCtx?: number;
  /** Only shown on Apple Silicon Macs (unified memory profiles like Mac 24 GB UD-IQ2_S). */
  appleOnly?: boolean;
  mtp: boolean;
  /** Speculative MTP draft depth (--spec-draft-n-max). Defaults to 3; Qwen4 runs best at 2 (hybrid profiles lose speed at 3). */
  mtpDraftMax?: number;
  /** VRAM (GB) for the full model + vision + a comfortable context. */
  recommendedVramGb: number;
  /** Below this the model does not fit on the GPU at all. */
  minVramGb: number;
  /**
   * KV cache cost per context token at q8_0 (KiB), MTP draft context included.
   * Drives the budget -> context estimate. Qwen3.8 27B: 44.6 measured; others estimated.
   */
  kvKiBPerToken: number;
  /** KV cache type (default q8_0). q4_0 halves the cache where VRAM is tightest. */
  kvCacheType?: "q8_0" | "q4_0";
  /**
   * Mixture of experts. When the card can't hold the whole model with MOE_CTX of
   * context, expert weights go to the CPU instead of the context shrinking: only
   * ~3B parameters run per token, so it stays fast (12 GB card: 133 tok/s, 64K).
   */
  moe?: boolean;
  /** Context kept by a MoE model when offloading experts (defaults to MOE_CTX = 64K). */
  moeCtx?: number;
  /** Always run the vision projector on the CPU to save ~1 GB of VRAM (e.g. 8 GB cards). */
  forceVisionOnCpu?: boolean;
  /** Minimum system RAM (GB) required when heavy MoE CPU offloading is needed (e.g. 28 for 32 GB PCs). */
  minRamGb?: number;
  /** Override --load-mode ("none" pins only CPU-offloaded MoE experts in RAM and avoids mmap faults). */
  loadMode?: "mmap" | "none";
  /** Reasoning tag parser passed to --reasoning-format (defaults to "deepseek"; "auto" parses [THINK]...). */
  reasoningFormat?: "deepseek" | "auto";
  /**
   * Where thinking starts and ends, sent with the reasoning limit. Only for templates whose
   * parser does not tell llama.cpp: without them it silently drops the limit (b13494, Muse).
   */
  reasoningTags?: { start: string; end: string };
  /** Optional Jinja chat template filename bundled under server/templates/ (--chat-template-file). */
  chatTemplateFile?: string;
  /** Optional custom runtime folder prefix in paths.runtime (e.g. "pr35028" or "ortaria-win-sm89"). */
  runtimeTag?: string;
  /** Inference engine backend (defaults to "llama" for llama-server; "ortaria" for ds4-server; "strata" for Strata; "basalt": basalt.ts). */
  engine?: "llama" | "ortaria" | "strata" | "basalt";
  /** Basalt pack: what it puts on the card, drafter included. Vision and drafter are in `main`. */
  basalt?: { cardMiB: number; standIns?: string[] };
  /** Ortaria (ds4-server) specific launch tuning for hybrid VRAM/RAM MoE streaming. */
  ortaria?: {
    cacheExperts: number;
    ctx: number;
    mtpDraft: number;
  };
  /** Strata: context, and the files it needs beside the weights (`mtp` turns the draft on). */
  strata?: {
    ctx: number;
    draft: HfFile;
    tokenizer: HfFile;
  };
  sampling: { temp: number; topP: number; topK: number; minP: number };
  /** OMP model "compat" block for this family. */
  ompCompat: Record<string, unknown>;
  reasoningEfforts: string[] | null;
  /**
   * Start conversations at "high" and warn below it. Same Tetris prompt, judged by a rule-based
   * tester: Muse 3/5 low, 3/5 medium, 14/15 high; Swift Qwen4 2/5 low, 9/10 high.
   */
  adviseHighEffort?: boolean;
}

export interface CatalogMcp {
  id: string;
  label: string;
  description: string;
  /** Approximate prompt cost in an OMP session. */
  tokens: number;
  enabledByDefault: boolean;
  /** Executable that must be on PATH. */
  requires: "npx" | null;
  command: string;
  args: string[];
  /** When set, only these MCP tool names are exposed to the agent (saves prompt context). */
  allowedTools?: string[];
  env?: Record<string, string>;
}

export const ORTARIA_RUNTIME = {
  repo: "Capetlevrai/ia-locale",
  tag: "runtime-ortaria-win-v2",
  asset: "ortaria-win-v2.zip",
  dirName: "ortaria-win-v2",
  size: 458603557,
  sizeMb: 438,
  sha256: "d3d1c231c3fd66195b9a61eadffdc0dcb8da23bbf84b6cab5b236d6e70f6128f",
} as const;

/**
 * Strata (MIT): a launcher that carries its own Python, and the NemoChonk engine it drives. Both
 * archives come from the project's release; sizes and checksums from its SHA256SUMS.txt.
 * 0.1.94 at least: 0.1.93 refuses the IQ2_XXS weights (GGUF type 19).
 */
export const STRATA_RUNTIME = {
  repo: "Niko1221/Strata",
  tag: "v0.2.44",
  dirName: "strata-0.1.96",
  /** From the engine's manifest (engine-component.json, min_driver). */
  minDriver: "580.65",
  sizeMb: 607,
  launcher: {
    asset: "strata-control-0.1.96-windows-x86_64.zip",
    size: 64210729,
    sha256: "cd2e3e106de2966cc3253ea78a8e2ef0875873ea7d688e53c040b566c0d47a21",
  },
  engine: {
    asset: "strata-nemochonk-0.1.96-windows-x86_64-cuda-cuda13.tar.gz",
    size: 571777219,
    sha256: "97d5c923ea4622ae5dffd6e83272dacf5746e925d7874911485164aff617aff5",
  },
} as const;

/** GSQ-RCO weights Strata can serve, smallest last. */
const STRATA_MISTRAL_FILES = {
  IQ3_S: { size: 39965122144, sha256: "39f1a2f2c07d827973a198e65a7ede995d5e137cf6562e0012c11c0c21276409" },
  IQ3_XXS: { size: 37009231456, sha256: "2cf406d8e2e4d1ac09012c77a5e47a0933ff91d2a80b174dffa053b067285276" },
  IQ2_S: { size: 34051706464, sha256: "b069ce9b8cccaf8d7fd03c632e9558d175b5d6b530da5990813cab950755816d" },
  IQ2_XS: { size: 31086095968, sha256: "4ad38de37c7f537aa6ee4d23699a890f2b1fd05d9c91f53325353e8ebc15997a" },
  IQ2_XXS: { size: 28141301344, sha256: "b989bc6f1353aae89e4678e8c46031fb3d699c4a245674e8d875a4c1f46b7906" },
} as const;

/** The compression of the Strata profile: change this word, nothing else. */
const STRATA_MISTRAL_QUANT: keyof typeof STRATA_MISTRAL_FILES = "IQ2_XXS";

/**
 * Strata tells the builds apart by their file name: `localName` keeps the original one.
 * The revision Strata 0.1.94 pins (113bcf61) is gone from Hugging Face; this one has the same files.
 */
const STRATA_MISTRAL_MAIN: HfFile = {
  repo: "ISTA-DASLab/NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-GGUF",
  file: `NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-${STRATA_MISTRAL_QUANT}.gguf`,
  revision: "e91443894077fb5c48c426c242fe05e277bf9137",
  ...STRATA_MISTRAL_FILES[STRATA_MISTRAL_QUANT],
  localName: `NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-${STRATA_MISTRAL_QUANT}.gguf`,
};

const STRATA_MISTRAL_COMPANIONS = {
  repo: "strata-engine/NemoChonk-Nano-95B-A7B-Preview-Strata",
  revision: "d3b310494081437ae27c6617e733d733ce43a098",
};
/** DMTP5 draft, same for every compression. Pinned by Strata (nemochonk_family.py), checked on Hugging Face. */
const STRATA_MISTRAL_DRAFT: HfFile = {
  ...STRATA_MISTRAL_COMPANIONS,
  file: "NemoChonk-Nano-95B-A7B-DMTP5.strata",
  size: 1075544064,
  sha256: "af6e03223b72cf7533fee38bd378751f35c94bb081b6051ea75d68ab227aa86a",
  localName: "NemoChonk-Nano-95B-A7B-DMTP5.strata",
};
const STRATA_MISTRAL_TOKENIZER: HfFile = {
  ...STRATA_MISTRAL_COMPANIONS,
  file: "tokenizer/tokenizer.json",
  size: 22176222,
  sha256: "d1a79d6979bfe8037c6ef5cb42812ce9e0740261cdcdcd3e42e6e0d7d81547e3",
  localName: "NemoChonk-Nano-95B-A7B-tokenizer.json",
};

export const RUNTIME = {
  /**
   * llama.cpp b13494 adds Muse Glimmer 1.5 with DFlash-2 and vision (PR #35153).
   */
  tag: "b13494",
  repo: "ggml-org/llama.cpp",
  /**
   * CUDA on NVIDIA (Blackwell, compute 12.x, needs the CUDA 13 build), Vulkan on AMD and
   * Intel or when forced, Metal on a Mac. Vulkan on an RTX 4090 (2026-10-18): MTP, vision,
   * tools and --fit all work; ~15 % slower writing, reading 2-3x slower, first prompt +15 s
   * (shader compile).
   */
  variantFor(gpu: Pick<GpuInfo, "vendor" | "computeCap" | "name" | "deviceId">, backend: Backend = "auto", platform: NodeJS.Platform = process.platform): RuntimeVariant {
    if (platform === "darwin") return "metal";
    const family = backend === "vulkan" ? null : ROCM.familyFor(gpu, platform);
    if (family && (backend === "rocm" || ROCM.isDefault(family, platform))) return `rocm-${family}`;
    if (backend === "vulkan" || gpu.vendor !== "nvidia") return "vulkan";
    if (gpu.computeCap >= 12) return "cuda-13.5";
    return platform === "win32" ? "cuda-12.4" : "cuda-12.8";
  },
  /** Release archives: the engine, plus NVIDIA's CUDA libraries for the CUDA builds. */
  assets(variant: RuntimeVariant, platform: NodeJS.Platform = process.platform): string[] {
    const { tag } = RUNTIME;
    if (variant === "metal") return [`llama-${tag}-bin-macos-arm64.tar.gz`];
    if (isRocm(variant)) return [ROCM.asset(variant, platform)];
    if (platform === "win32") {
      const engine = `llama-${tag}-bin-win-${variant}-x64.zip`;
      return variant === "vulkan" ? [engine] : [engine, `cudart-llama-bin-win-${variant}-x64.zip`];
    }
    const engine = `llama-${tag}-bin-ubuntu-${variant}-x64.tar.gz`;
    return variant === "vulkan" ? [engine] : [engine, `cudart-llama-${tag}-bin-ubuntu-${variant}-x64.tar.gz`];
  },
  /** Approximate download, shown before it starts (MB). */
  downloadMb(variant: RuntimeVariant): number {
    if (isRocm(variant)) return ROCM.archive(variant).sizeMb;
    return variant === "vulkan" || variant === "metal" ? 30 : 650;
  },
};

const QWEN_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  maxTokensField: "max_tokens",
  thinkingFormat: "qwen-chat-template",
  qwenTemplateReasoningEffort: true,
  reasoningContentField: "reasoning_content",
  requiresReasoningContentForToolCalls: true,
};

const QWEN_SAMPLING = { temp: 1.0, topP: 0.95, topK: 20, minP: 0.0 };

const MISTRAL5_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  maxTokensField: "max_tokens",
  thinkingFormat: "qwen-chat-template",
  qwenTemplateReasoningEffort: true,
  reasoningContentField: "reasoning_content",
  requiresReasoningContentForToolCalls: true,
};

const MISTRAL5_SAMPLING = { temp: 1.0, topP: 1.0, topK: 0, minP: 0.005 };

/** AtomicChat's Mistral 5 (NemoChonk-Nano-95B-A7B-Preview) repo, pinned for exact size & SHA-256. */
const NEMOCHONK_BASE_REVISION = "bdfb367d5cc359c787bd7a92492c6751d737915c";

/** Official ggml-org Q8_0 vision projector for Mistral 5 NemoChonk (1.70 GiB, runs on CPU to keep MoE experts in VRAM). */
const MISTRAL5_MMPROJ: HfFile = {
  repo: "ggml-org/NemoChonk-Nano-95B-A7B-Preview-GGUF",
  file: "mmproj-NemoChonk-Nano-95B-A7B-Preview-Q8_0.gguf",
  revision: "48991d10ec5bf9742ac5f36964b3109b393728db",
  size: 1827190752,
  sha256: "8684b6ce25ab0206fb4fdcf61d491ad9ae9d685c5f0282b580aee67778061345",
  localName: "mmproj-NemoChonk-Nano-95B-A7B-Preview-Q8_0.gguf",
};

/**
 * Unsloth's Qwen4-35B-A3B repo, pinned so sizes and SHA-256 hashes stay exact.
 * 2026-12-07 (`252c8a4e`): official Qwen4 MTP weights update in shard 1 (+19.1% on RTX 4090
 * 24 GB UD-IQ4_XS, +8.5% on 16 GB hybrid UD-IQ3_XXS; same file size, bit-identical greedy output).
 */
const QWEN4_REVISION = "252c8a4e6592fd0e6e9a603f0230eb55eddcbe5c";
const QWEN4_OLD_REVISION = "85a51187d937d87d799be9a10fa30732ee31432c";

/** Shared IQ4_NL per-layer n-gram table (Engram) for all Qwen4 quants up to UD-Q4_K_XL. Stays on SSD. */
const QWEN4_ENGRAM: HfFile = {
  repo: "unsloth/Qwen4-35B-A3B-GGUF",
  file: "engram/Qwen4-35B-A3B-engram-IQ4_NL.gguf_file",
  revision: QWEN4_REVISION,
  size: 11520258240,
  sha256: "da740466adc6ca45106b7bb1612a6f47be3c0079364be382c299aa001287ba2b",
  localName: "Qwen4-35B-A3B-engram-IQ4_NL.gguf_file",
};

const QWEN4_MMPROJ: HfFile = {
  repo: "unsloth/Qwen4-35B-A3B-GGUF",
  file: "mmproj-BF16.gguf",
  revision: QWEN4_REVISION,
  size: 902822144,
  sha256: "db3ccef727493272bd338ca87a3e186caaf5fe442118de1c561f7e07ac15a70e",
  localName: "Qwen4-35B-A3B-mmproj-BF16.gguf",
};

/** Swift Qwen4 (UkisAI): fine-tune of Qwen4 35B-A3B that thinks less, Unsloth-based quants. */
const SWIFT_QWEN4_REVISION = "13978aa0c053a7fc10fd10b8e68daf6bb4627f10";
const SWIFT_QWEN4_ENGRAM: HfFile = {
  repo: "ukisai/Swift-Qwen4-35B-A3B-GGUF",
  file: "engram/Swift-Qwen4-35B-A3B-engram-IQ4_NL.gguf_file",
  revision: SWIFT_QWEN4_REVISION,
  size: 11520258240,
  sha256: "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4",
  localName: "Swift-Qwen4-35B-A3B-engram-IQ4_NL.gguf_file",
};

/** Shared UD-IQ3_XXS weights used by both the 12-16 GB and 10 GB Qwen4 profiles. */
const QWEN4_IQ3_MAIN: HfFile = {
  repo: "unsloth/Qwen4-35B-A3B-GGUF",
  file: "UD-IQ3_XXS/Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf",
  revision: QWEN4_REVISION,
  size: 17214963808,
  sha256: "baf836c679dd4613b4a91948a70e9aa7ca7ce4f5195083f9e46b60b6c0cd9f30",
  localName: "Qwen4-35B-A3B-UD-IQ3_XXS-00001-of-00002.gguf",
  mtpPatch: {
    oldRevision: QWEN4_OLD_REVISION,
    oldSha256: "5dd9d1b30830d9573649aa1d2d2e5a6533e2f6c8eba27bd6e042c6a2adb50ecb",
    oldMtpSha256: "35a583b04929ae0253ff7113f54b549501ca3e5db11304f2fccf1f5de0cdcb2b",
    newMtpSha256: "05cb20f2a2d2b78535ddf8fdd2a3463feb179c9904f117d1584dd90516bfad7f",
    patchBytes: 486792192,
  },
};

/** Shared UD-IQ2_S weights (13.06 GiB) used only on 24 GB Apple Silicon Macs (unified memory). */
const QWEN4_IQ2_MAIN: HfFile = {
  repo: "unsloth/Qwen4-35B-A3B-GGUF",
  file: "UD-IQ2_S/Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf",
  revision: QWEN4_REVISION,
  size: 14020075616,
  sha256: "b3564a9210e118b22a3062d741ab28a8e1038f6a94ae9b8e0ae3217cb368f8c4",
  localName: "Qwen4-35B-A3B-UD-IQ2_S-00001-of-00002.gguf",
};

/**
 * AtomicChat's 102 MB uncensored LoRA (scale 1.8). Used only on Mac 24 GB where the 31-35 GB
 * monolithic GGUFs don't fit in Metal unified memory (~52 tok/s on M6 24 GB, 0 refusals).
 * Not used on NVIDIA/PC: measured -57% speed on RTX 4090 (73 vs 128 tok/s for monolithic AD-IQ4_XS).
 */
const ATOMICCHAT_LORA: HfFile & { scale: number } = {
  repo: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
  file: "Qwen4-35B-A3B-Uncensored-LoRA.gguf",
  revision: "4bcd4fe6e84c725270e24ef55865bbda0b0db246",
  size: 107287392,
  sha256: "d9f44af775ba702c6f4ca89febedff25b2823865fab25c85a33622df9ffc9042",
  localName: "Qwen4-35B-A3B-Uncensored-LoRA-1.8.gguf",
  scale: 1.8,
};

/**
 * AtomicChat's uncensored Qwen4-35B-A3B repo, pinned so sizes and SHA-256 hashes stay exact.
 * 2026-12-05: every GGUF was re-quantized from a stronger edit (refusal direction at scale 1.8
 * instead of 1.1) and pushed under the same file names. Was 0217a7f2 (scale 1.1); the local
 * names carry "-r2" so a file from that revision is not taken for the new one (HfFile.replaces).
 * 2026-12-08: same weights, cut in two (n-gram table apart); the single files of cad1f6be answer
 * 403 since. Main moved on to other weights ("v6", 2026-12-11), never measured here.
 */
const ATOMICCHAT_REVISION = "95e7771c7eddf10c46201b6f425bf03d353b175c";

const SWIFT_MMPROJ: HfFile = {
  repo: "ukisai/Swift-1.5-Qwen3.8-27B-GGUF",
  file: "mmproj-Swift-1.5-Qwen3.8-27B-F16.gguf",
  revision: "14bfe4b42be4a925d98816db830155f476c605e7",
  size: 927606912,
  sha256: "10a24dc46eb801ad794886ef27ea1e43634d35388dfaf2e2374b7a8b67faf526",
  localName: "mmproj-Swift-1.5-Qwen3.8-27B-F16.gguf",
};

const MUSE_GLIMMER_REVISION = "1491ead86f7115fd71108463163dbe4382e749d1";
/** AtomicChat's abliterated Muse Glimmer 1.5 30B repo, pinned for exact size & SHA-256. */
const MUSE_GLIMMER_UNCENSORED_REVISION = "e7a89419e5ef0e888720dd2eca9c7e76fdbfb9a2";
const MUSE_GLIMMER_REASONING_TAGS = { start: " to=self<|message|>", end: "<|eom|>" };
const MUSE_GLIMMER_SAMPLING = { temp: 1.0, topP: 0.95, topK: 64, minP: 0.0 };
const MUSE_GLIMMER_COMPAT = { ...QWEN_COMPAT };
const MUSE_GLIMMER_DFLASH: NonNullable<CatalogModel["dflash"]> = {
  repo: "unsloth/Muse-Glimmer-1.5-30B-GGUF",
  file: "dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
  revision: MUSE_GLIMMER_REVISION,
  size: 1883987232,
  sha256: "06617fd223cfaaa9ced6eb06d926a63e28b91f3ddfe9601de39933203f0e4be9",
  localName: "dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
  draftMax: 15,
  specType: "draft-dflash2",
  defaultOn: true,
};
const MUSE_GLIMMER_MMPROJ: HfFile = {
  repo: "unsloth/Muse-Glimmer-1.5-30B-GGUF",
  file: "mmproj-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
  revision: MUSE_GLIMMER_REVISION,
  size: 1664293824,
  sha256: "117d56155de6e58119cc05d29ec1a7a9870c27430ec519648c3323bd3179a629",
  localName: "mmproj-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
};

export const MODELS: CatalogModel[] = [
  {
    id: "muse-glimmer-1.5-30b-24",
    label: "Muse Glimmer 1.5 30B — 24 Go",
    technical: "Meta / Unsloth · Muse Glimmer 1.5 30B (dense + DFlash-2) · UD-Q4_K_XL",
    description: "UD-Q4_K_XL (14,6 Go), conversion quasi sans perte du QAT INT4, avec décodeur spéculatif DFlash-2 Q4_K_M (1,75 Go). Le cache KV très léger (~7 Kio/token) permet un long contexte sur 24 Go de VRAM.",
    // Measured 2026-12-19 on RTX 4090 (24 GB) + 32 GB RAM (llama.cpp b13494 CUDA 12.4, q8_0 KV, --reasoning-format auto):
    // Without DFlash (128K ctx): 54.1 tok/s decode, 1211 tok/s prompt, 15.9 GiB VRAM.
    // With DFlash-2 (draftMax 15, 528K ctx via --fit): 214.5 tok/s decode (4.0x), 912.5 tok/s prompt, 38.1% draft acc, 21.5 GiB VRAM (22.1 GiB peak), 2.1 GiB RAM. Clean TS + tool calls.
    main: {
      repo: "unsloth/Muse-Glimmer-1.5-30B-GGUF",
      file: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
      revision: MUSE_GLIMMER_REVISION,
      size: 15686273120,
      sha256: "638bff03d01a73b9a6efb869f8044e629f42664e947d1fc41956cdc192d584fa",
      localName: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
    },
    dflash: MUSE_GLIMMER_DFLASH,
    mmproj: MUSE_GLIMMER_MMPROJ,
    mtp: false,
    recommendedVramGb: 23,
    minVramGb: 19,
    kvKiBPerToken: 7,
    reasoningFormat: "auto",
    reasoningTags: MUSE_GLIMMER_REASONING_TAGS,
    sampling: MUSE_GLIMMER_SAMPLING,
    ompCompat: MUSE_GLIMMER_COMPAT,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    adviseHighEffort: true,
  },
  {
    id: "muse-glimmer-1.5-30b-16",
    label: "Muse Glimmer 1.5 30B — 16 Go (hybride RAM)",
    technical: "Meta / Unsloth · Muse Glimmer 1.5 30B (dense + DFlash-2) · UD-IQ3_XXS",
    description: "UD-IQ3_XXS (12,2 Go), le plus compact des Q3, de meilleure qualité que les Q2, avec DFlash-2 Q4_K_M (1,75 Go). Quelques couches passent automatiquement en RAM si nécessaire (32 Go de RAM conseillés).",
    // Measured 2026-12-19 on RTX 4090 (16 GB sim via --fit-target, ~14.3 GiB budget) + 9800X3D + 32 GB RAM (llama.cpp b13494, 32K ctx, mmap, DFlash-2 draftMax 15):
    // 82.1 tok/s decode, 540.7 tok/s prompt, 36.5% draft acc, 14.3 GiB VRAM delta (14.8 GiB peak), 14.1 GiB RAM. Clean TS + reasoning + tool calls.
    main: {
      repo: "unsloth/Muse-Glimmer-1.5-30B-GGUF",
      file: "Muse-Glimmer-1.5-30B-UD-IQ3_XXS.gguf",
      revision: MUSE_GLIMMER_REVISION,
      size: 13124419872,
      sha256: "918bf98a2073289dae48e07bfcd3de764140a68ae1fda41e472cc99328ad4de1",
      localName: "Muse-Glimmer-1.5-30B-UD-IQ3_XXS.gguf",
    },
    dflash: MUSE_GLIMMER_DFLASH,
    mmproj: MUSE_GLIMMER_MMPROJ,
    mtp: false,
    denseOffload: true,
    denseOffloadCtx: 32768,
    loadMode: "mmap",
    forceVisionOnCpu: true,
    recommendedVramGb: 16,
    minVramGb: 14,
    minRamGb: 24,
    kvKiBPerToken: 7,
    reasoningFormat: "auto",
    reasoningTags: MUSE_GLIMMER_REASONING_TAGS,
    sampling: MUSE_GLIMMER_SAMPLING,
    ompCompat: MUSE_GLIMMER_COMPAT,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    adviseHighEffort: true,
  },
  {
    id: "swift-qwen4-35b-a3b-24",
    label: "Swift Qwen4 35B-A3B — 24 Go",
    technical: "UkisAI · Swift Qwen4 35B-A3B (MoE + Engram SSD) · IQ4_XS",
    description: "Qwen4 affiné par UkisAI pour réfléchir moins longtemps, avec vision et MTP. La table Engram (10,7 Go) reste sur le SSD sans prendre de VRAM.",
    main: {
      repo: "ukisai/Swift-Qwen4-35B-A3B-GGUF",
      file: "IQ4_XS/Swift-Qwen4-35B-A3B-IQ4_XS-00001-of-00002.gguf",
      revision: SWIFT_QWEN4_REVISION,
      size: 20516282336,
      sha256: "5789d454f5edafd01ad383212d223d30ed7c6859c1525f98f8c251adb45bb2b3",
      localName: "Swift-Qwen4-35B-A3B-IQ4_XS-00001-of-00002.gguf",
    },
    ple: SWIFT_QWEN4_ENGRAM,
    // UkisAI left the vision tower unchanged: same projector as Qwen4.
    mmproj: QWEN4_MMPROJ,
    mtp: true,
    mtpDraftMax: 2,
    moe: true,
    recommendedVramGb: 23,
    minVramGb: 18,
    kvKiBPerToken: 15,
    sampling: QWEN_SAMPLING,
    ompCompat: QWEN_COMPAT,
    reasoningEfforts: ["low", "high", "xhigh"],
    adviseHighEffort: true,
  },
  {
    id: "qwen4-35b-a3b-24",
    label: "Qwen4 35B-A3B — 24 Go",
    technical: "Unsloth · Qwen4 35B-A3B (MoE + Engram SSD) · UD-IQ4_XS",
    description: "Modèle de code et vision (35B, 3B actifs, MTP). La table Engram (10,7 Go) reste sur le SSD sans prendre de VRAM.",
    main: {
      repo: "unsloth/Qwen4-35B-A3B-GGUF",
      file: "UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf",
      revision: QWEN4_REVISION,
      size: 20516282464,
      sha256: "9ac1d6d207656af457571f7acd06896f0af1a71c40cd14ea1c99d2c1d2bd1832",
      localName: "Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf",
      mtpPatch: {
        oldRevision: QWEN4_OLD_REVISION,
        oldSha256: "513d029c8c267ee07c9d6742dd9958629bb73d4046604524ce3a6734b813120c",
        oldMtpSha256: "0685463a1d6f8f93db4f2f6773c0e0d55cc2e73bdcc1c2b233bef557f0540dbb",
        newMtpSha256: "ff6c85ba40005156864b4a4524042eef7cde970bc0b577ac1d48bbb6a6430948",
        patchBytes: 593886208,
      },
    },
    ple: QWEN4_ENGRAM,
    mmproj: QWEN4_MMPROJ,
    mtp: true,
    mtpDraftMax: 2,
    moe: true,
    recommendedVramGb: 23,
    minVramGb: 18,
    // Measured 2026-12-08 on RTX 4090 (llama.cpp b12977, 64K ctx, q8_0 + updated MTP d2, 4 prompts greedy):
    // 144.6 -> 172.2 tok/s (+19.1%, 69.5% acceptance vs 57.8% before, 0.59 GB in-place patch).
    // 680 MiB KV + 170 MiB indexer + 68 MiB MTP KV + 17 MiB MTP indexer = 935 MiB (14.6 KiB/tok).
    kvKiBPerToken: 15,
    sampling: QWEN_SAMPLING,
    ompCompat: QWEN_COMPAT,
    reasoningEfforts: ["low", "high", "xhigh"],
  },
  {
    id: "qwen4-35b-a3b-16",
    label: "Qwen4 35B-A3B — 12 et 16 Go",
    technical: "Unsloth · Qwen4 35B-A3B (MoE + Engram SSD) · UD-IQ3_XXS",
    description: "Hybride VRAM + RAM (64K de contexte, qualité 3-bit propre dès le 1er jet) : 32 Go de RAM conseillés sur 12 Go ; la table Engram (10,7 Go) reste sur le SSD.",
    // Measured 2026-12-08 on RTX 4090 (b12977, updated MTP depth 2, 64K ctx, 4 prompts greedy):
    // 16 GB sim: 97.2 -> 105.5 tok/s (+8.5%, 65.7% acc; depth 3 drops to 97.8 on hybrid).
    // Full GPU: 180.3 -> 194.4 tok/s d2 / 196.3 tok/s d3 (+8.9%, +35.7% vs no MTP).
    // 12 GB sim (2026-12-04): 77.4 tok/s decode, 23/42 overflowing, Breakout first-shot clean (8 turns vs 61 for IQ2_S).
    main: QWEN4_IQ3_MAIN,
    ple: QWEN4_ENGRAM,
    mmproj: QWEN4_MMPROJ,
    mtp: true,
    mtpDraftMax: 2,
    moe: true,
    recommendedVramGb: 12,
    minVramGb: 11,
    kvKiBPerToken: 15,
    sampling: QWEN_SAMPLING,
    ompCompat: QWEN_COMPAT,
    reasoningEfforts: ["low", "high", "xhigh"],
  },
  {
    id: "qwen4-35b-a3b-8-10go",
    label: "Qwen4 35B-A3B — 8 et 10 Go (32 Go RAM)",
    technical: "Unsloth · Qwen4 35B-A3B (MoE + Engram SSD) · UD-IQ3_XXS · contexte 32K · vision CPU",
    description: "Profil adapté aux cartes 8 et 10 Go avec 32 Go de RAM minimum : contexte 32K et vision sur processeur pour garder plus d'experts sur le GPU.",
    // Measured 2026-12-04 on RTX 4090 + 9800X3D (b12977, 32K ctx, vision CPU):
    // 10 GB sim (~9 GiB): 68.2 tok/s decode, 793 tok/s prompt, 23/42 layers overflowing.
    //  8 GB sim (~7 GiB): 47-70 tok/s decode, 613-718 tok/s prompt, 31/42 layers overflowing, ~18.2 GiB WorkingSet / 11 GiB commit.
    main: QWEN4_IQ3_MAIN,
    ple: QWEN4_ENGRAM,
    mmproj: QWEN4_MMPROJ,
    mtp: true,
    mtpDraftMax: 2,
    moe: true,
    moeCtx: 32768,
    forceVisionOnCpu: true,
    recommendedVramGb: 8,
    minVramGb: 8,
    minRamGb: 28,
    kvKiBPerToken: 15,
    sampling: QWEN_SAMPLING,
    ompCompat: QWEN_COMPAT,
    reasoningEfforts: ["low", "high", "xhigh"],
  },
  {
    id: "swift15-27b-iq4",
    label: "Swift 1.5 — 24 Go",
    technical: "UkisAI Swift 1.5 (affinage de Qwen3.8 27B) · IQ4_XS",
    description: "",
    main: {
      repo: "ukisai/Swift-1.5-Qwen3.8-27B-GGUF",
      file: "Swift-1.5-Qwen3.8-27B-IQ4_XS.gguf",
      revision: "14bfe4b42be4a925d98816db830155f476c605e7",
      size: 15475951296,
      sha256: "e3b59faa312a6202d7ac0a2400123956104bc720e77f6ff21c754aec5c3740df",
      localName: "Swift-1.5-Qwen3.8-27B-IQ4_XS.gguf",
    },
    mmproj: SWIFT_MMPROJ,
    mtp: true,
    recommendedVramGb: 23,
    minVramGb: 19,
    kvKiBPerToken: 45,
    sampling: QWEN_SAMPLING,
    ompCompat: QWEN_COMPAT,
    reasoningEfforts: ["low", "medium", "xhigh"],
  },
  {
    id: "swift15-27b-iq3",
    label: "Swift 1.5 — 16 Go",
    technical: "UkisAI Swift 1.5 (affinage de Qwen3.8 27B) · GSQ-RCO IQ3_XXS",
    description: "",
    main: {
      repo: "ukisai/Swift-1.5-Qwen3.8-27B-GSQ-RCO-GGUF",
      file: "Swift-1.5-Qwen3.8-27B-GSQ-RCO-IQ3_XXS-mtp.gguf",
      revision: "d74895bbe5db4bec1e0024e7cc87d59c02d7631a",
      size: 10442827776,
      sha256: "e23eb251493b8a89f7d0217590b593e696ac9bacaeac8605541e477533dc5838",
      localName: "Swift-1.5-Qwen3.8-27B-GSQ-RCO-IQ3_XXS-mtp.gguf",
    },
    mmproj: SWIFT_MMPROJ,
    mtp: true,
    recommendedVramGb: 16,
    minVramGb: 13,
    kvKiBPerToken: 45,
    sampling: QWEN_SAMPLING,
    ompCompat: QWEN_COMPAT,
    reasoningEfforts: ["low", "medium", "xhigh"],
  },
  {
    id: "qwen4-35b-a3b-mac24",
    label: "Qwen4 35B-A3B — Mac 24 Go (texte seul)",
    technical: "Unsloth · Qwen4 35B-A3B (MoE + Engram SSD) · UD-IQ2_S · sans vision",
    description: "Profil rapide pour Mac 24 Go (mémoire unifiée) : 64K de contexte, vision coupée pour tenir tout sur le GPU (~57 tok/s sur Mac mini M6 24 Go). 2-bit : un peu moins précis que Swift 1.5 sur les tâches très complexes.",
    // Measured 2026-12-08 by tester on Mac mini M6 24 GB (~17.8 GiB Metal):
    // 42/42 GPU, 57 tok/s median write (47-60), 566-595 tok/s prompt, 64K ctx, 14s cold load.
    main: QWEN4_IQ2_MAIN,
    ple: QWEN4_ENGRAM,
    appleOnly: true,
    mtp: true,
    mtpDraftMax: 2,
    moe: true,
    recommendedVramGb: 16,
    minVramGb: 15,
    kvKiBPerToken: 15,
    sampling: QWEN_SAMPLING,
    ompCompat: QWEN_COMPAT,
    reasoningEfforts: ["low", "high", "xhigh"],
  },
  {
    id: "mistral5-nemochonk-95b-ortaria-24",
    label: "Mistral 5 Turbo — 24 Go (32 Go RAM)",
    technical: "Ortaria · Mistral 5 NemoChonk-Nano 95B-A7B (ds4-server CUDA + MTP-2 + Vision CUDA) · Q3K-GPTQ",
    description:
      "Moteur natif Windows CUDA Ortaria v2 (ds4-server, téléchargé en 1 clic) avec tampon DMA 30,9 Mio, MTP-2 et Vision CUDA : contexte 128K (~93–114 tok/s avec vision, ~94–121 sans, 84,8 tok/s à 112K remplis) vérifié sur RTX 4090 + 32 Go RAM, 0 lecture SSD. Compatible mode Budget VRAM (ex. 18 Go pour OBS/Twitch : ~61–82 tok/s avec 6,5 Go libres). RTX 3090/5090 incluses.",
    // Measured 2026-12-21 on RTX 4090 (24 GB) + 32 GB RAM + Ryzen 7 9800X3D (native Windows CUDA ds4-server.exe v2, 30.9 MiB DMA bounce buffer, MTP-2, 0 SSD reads):
    // 8K ctx (6700 experts, no vision): 105.8 tok/s CSV (TTFT 0.61s), 107.9 tok/s Story FR, 134.5 tok/s Copy, 2.77s recall (180 tags), 18-20s cold load.
    // 128K ctx (6200 experts, no vision, 22.6 GiB VRAM, 1.9 GiB free): 94.0 tok/s CSV, 97.7 tok/s Story FR, 120.8 tok/s Copy, 84.8 tok/s at 112K filled.
    // 128K ctx + CUDA Vision (6200 experts, DS4_M5_VISION_CACHE_MB=0, 22.8 GiB VRAM, 1.35 GiB free): 92.7 tok/s CSV (peak 97.8), 96.7 Story, 113.9 Copy (peak 117.5), exact OCR in 4.45s.
    // 128K ctx + CUDA Vision OBS/Twitch -6 GB VRAM budget (4000 experts, 17.6 GiB VRAM, 6.58 GiB free): 55.2-61.2 CSV, 60.9-64.8 Story, 78.1-82.4 Copy, exact OCR in 9.79s.
    main: {
      repo: "OrtariaCore/NemoChonk-Nano-95B-Q3K-GPTQ-GGUF",
      file: "nano-q8d-q3k-opt.gguf",
      revision: "70540b84a84cdc2074f037bf5a37e5b17743fd4a",
      size: 45681399808,
      sha256: "a19333278ed950b67f8023e82dcc0b0396c4d48ac82307c96f18dafe1f16df88",
      localName: "NemoChonk-Nano-95B-Q3K-GPTQ-Ortaria.gguf",
    },
    mmproj: {
      repo: "OrtariaCore/NemoChonk-Nano-95B-Q3K-GPTQ-GGUF",
      file: "mistral5-nano-vision-q8_0.gguf",
      revision: "5d1a3f836feb8acbc961e1061a3bc8a2ac6e8bec",
      size: 1777894784,
      sha256: "b2c76237b1d019f81bcec7546b986a8e672a0c099db6ec53f7d9a66821941640",
      localName: "mistral5-nano-vision-q8_0-Ortaria.gguf",
    },
    engine: "ortaria",
    runtimeTag: ORTARIA_RUNTIME.dirName,
    ortaria: {
      cacheExperts: 6200,
      ctx: 131072,
      mtpDraft: 2,
    },
    mtp: true,
    mtpDraftMax: 2,
    moe: true,
    moeCtx: 131072,
    recommendedVramGb: 24,
    minVramGb: 24,
    minRamGb: 30,
    kvKiBPerToken: 1,
    sampling: MISTRAL5_SAMPLING,
    ompCompat: MISTRAL5_COMPAT,
    reasoningEfforts: ["low", "high", "max"],
  },
  {
    id: "mistral5-nemochonk-95b-24-q3km",
    label: "Mistral 5 (NemoChonk 95B-A7B) — 24 Go (32 Go RAM)",
    technical: "AtomicChat · Mistral 5 NemoChonk-Nano 95B-A7B (MoE hybride + vision CPU) · Q3_K_M",
    description:
      "Modèle 95B (6,7B actifs) en Q3_K_M (44,3 Go, qualité 3-bit propre) avec vision Q8_0 sur processeur (0 Go de VRAM en plus) : ~38–42 tok/s sur RTX 4090 + 9800X3D, contexte 64K, directement sur llama.cpp b13494 officiel. Nécessite 32 Go de RAM.",
    // Measured 2026-12-19 on RTX 4090 (24 GB) + 32 GB RAM + Ryzen 7 9800X3D (official llama.cpp b13494 CUDA 12.4, 64K ctx, q8_0 KV, --load-mode mmap, --fit on --fit-target 1536):
    // Baseline: 39.2 tok/s decode, 21.8 GiB VRAM delta (22.5 GiB total), 18.9 GiB RAM.
    // With vision Q8_0 on CPU (--no-mmproj-offload): 38.1 tok/s text / 49.1 tok/s vision (0 MiB extra VRAM, verified clean OCR).
    // Speculative tested (kept off until PR #35025 GDP rollback & DFlash-2 GGUF land): MTP MXFP4 d1 = 30.2 tok/s GPU (80.8% acc) / 25.2 tok/s CPU (85.9% acc); ngram-mod = 32.8 tok/s (14.4% acc) — GDP checkpoint restores currently outweigh acceptance gain on 24 GB hybrid.
    main: {
      repo: "AtomicChat/NemoChonk-Nano-95B-A7B-Preview-GGUF",
      file: "NemoChonk-Nano-95B-A7B-Preview-Q3_K_M/NemoChonk-Nano-95B-A7B-Preview-Q3_K_M.gguf",
      revision: NEMOCHONK_BASE_REVISION,
      size: 47567111936,
      sha256: "2aa9ec382b285157a400cc46cc219fb787c8f80e2df9d83e6e0afe3b2da75b2d",
      localName: "NemoChonk-Nano-95B-A7B-Preview-Q3_K_M.gguf",
    },
    mmproj: MISTRAL5_MMPROJ,
    forceVisionOnCpu: true,
    mtp: false,
    moe: true,
    moeCtx: 65536,
    loadMode: "mmap",
    reasoningFormat: "auto",
    chatTemplateFile: "mistralai-NemoChonk.jinja",
    recommendedVramGb: 24,
    minVramGb: 20,
    minRamGb: 28,
    kvKiBPerToken: 6,
    sampling: MISTRAL5_SAMPLING,
    ompCompat: MISTRAL5_COMPAT,
    reasoningEfforts: ["low", "high", "max"],
  },
  {
    id: "mistral5-nemochonk-95b-strata-24",
    label: "Mistral 5 Strata — 24 Go (32 Go RAM)",
    technical: `Strata · Mistral 5 NemoChonk-Nano 95B-A7B (MoE + brouillon DMTP5) · GSQ-RCO ${STRATA_MISTRAL_QUANT}`,
    description:
      "Mistral 5 très compressé, servi par le moteur Strata (téléchargé en 1 clic). Contexte 64K, texte seulement. Windows et carte NVIDIA ; 32 Go de RAM.",
    // Measured 2026-12-26, Strata 0.1.96, IQ2_XXS + DMTP5, 64K, temperature 1, Windows, RTX 4090, 32 GB of RAM:
    // 151-193 tok/s with 1536 MiB of VRAM reserved, 122-153 with 4096 (next to OBS), ~26 s to load.
    // Same bench, 0.1.94: 122-125 and 113-116 (it did not draft at that temperature).
    // RTX 5080 Laptop 16 GB: 40-54 tok/s with 0.1.94, not measured with 0.1.96.
    main: STRATA_MISTRAL_MAIN,
    engine: "strata",
    runtimeTag: STRATA_RUNTIME.dirName,
    strata: { ctx: 65536, draft: STRATA_MISTRAL_DRAFT, tokenizer: STRATA_MISTRAL_TOKENIZER },
    mtp: true,
    moe: true,
    moeCtx: 65536,
    recommendedVramGb: 24,
    minVramGb: 16,
    minRamGb: 30,
    kvKiBPerToken: 10,
    sampling: MISTRAL5_SAMPLING,
    ompCompat: MISTRAL5_COMPAT,
    reasoningEfforts: ["low", "high", "max"],
  },
  // --- Uncensored (abliterated) models. Last in the list: never the recommended one. ---
  {
    id: "muse-glimmer-1.5-30b-uncensored-24",
    label: "Muse Glimmer 1.5 30B non censuré — 24 Go",
    technical: "AtomicChat · Muse Glimmer 1.5 30B Uncensored (dense + DFlash-2) · Q4_K_M",
    description: "Répond aussi aux demandes que les autres modèles refusent. Q4_K_M (15,8 Go) avec décodeur spéculatif DFlash-2 (1,75 Go) et vision simultanée partagés avec Muse Glimmer 1.5.",
    main: {
      repo: "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
      file: "Muse-Glimmer-1.5-30B-Uncensored-Q4_K_M.gguf",
      revision: MUSE_GLIMMER_UNCENSORED_REVISION,
      size: 16935316192,
      sha256: "8550cacbb313e343263de526873a3b2300da712b92e7600be4e3b1301c7381a3",
      localName: "Muse-Glimmer-1.5-30B-Uncensored-Q4_K_M.gguf",
    },
    // Abliteration edits the language model refusal direction only: shares DFlash-2 & vision projector.
    dflash: MUSE_GLIMMER_DFLASH,
    mmproj: MUSE_GLIMMER_MMPROJ,
    mtp: false,
    recommendedVramGb: 23,
    minVramGb: 20,
    kvKiBPerToken: 7,
    reasoningFormat: "auto",
    reasoningTags: MUSE_GLIMMER_REASONING_TAGS,
    sampling: MUSE_GLIMMER_SAMPLING,
    ompCompat: MUSE_GLIMMER_COMPAT,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    adviseHighEffort: true,
  },
  {
    id: "muse-glimmer-1.5-30b-uncensored-16",
    label: "Muse Glimmer 1.5 30B non censuré — 16 Go (hybride RAM)",
    technical: "AtomicChat · Muse Glimmer 1.5 30B Uncensored (dense + DFlash-2) · IQ3_XXS",
    description: "Répond aussi aux demandes que les autres modèles refusent. IQ3_XXS (10,4 Go, le plus petit Q3, sans descendre en Q2) avec DFlash-2 (1,75 Go) et délestage RAM automatique si besoin.",
    main: {
      repo: "AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF",
      file: "Muse-Glimmer-1.5-30B-Uncensored-IQ3_XXS.gguf",
      revision: MUSE_GLIMMER_UNCENSORED_REVISION,
      size: 11142406592,
      sha256: "ea4ebcef8c4090f1680733495f98aff51dd2eb3728f2d6b9b34c7a1b1d3e81d9",
      localName: "Muse-Glimmer-1.5-30B-Uncensored-IQ3_XXS.gguf",
    },
    dflash: MUSE_GLIMMER_DFLASH,
    mmproj: MUSE_GLIMMER_MMPROJ,
    mtp: false,
    denseOffload: true,
    denseOffloadCtx: 32768,
    loadMode: "mmap",
    forceVisionOnCpu: true,
    recommendedVramGb: 16,
    minVramGb: 14,
    minRamGb: 24,
    kvKiBPerToken: 7,
    reasoningFormat: "auto",
    reasoningTags: MUSE_GLIMMER_REASONING_TAGS,
    sampling: MUSE_GLIMMER_SAMPLING,
    ompCompat: MUSE_GLIMMER_COMPAT,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    adviseHighEffort: true,
  },
  {
    id: "qwen4-35b-a3b-uncensored-16-24",
    label: "Qwen4 35B-A3B non censuré — 16 et 24 Go",
    technical: "AtomicChat · Qwen4 35B-A3B Uncensored (MoE + Engram) · AD-IQ4_XS",
    description: "Répond aussi aux demandes que les autres modèles refusent. 32 Go de RAM conseillés (table Engram intégrée au fichier, 0 VRAM).",
    // Measured 2026-12-04 on RTX 4090 (b12977, MTP depth 2, 64K ctx):
    // 24 GB: 128 tok/s (71.6% MTP), Tetris first-shot clean (2m33s, 0 JS errors).
    // 16 GB sim: 80 tok/s (64.3% MTP), 22/42 layers overflowing, peak 14.5 GB VRAM.
    main: {
      repo: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
      file: "Qwen4-35B-A3B-Uncensored-AD-IQ4_XS-00001-of-00002.gguf",
      revision: ATOMICCHAT_REVISION,
      size: 22629933344,
      sha256: "e7b03195f657e6e226fc2357efa631821794abc744bbbef049685f58c892cf47",
      localName: "Qwen4-35B-A3B-Uncensored-AD-IQ4_XS-r2-00001-of-00002.gguf",
      replaces: ["Qwen4-35B-A3B-Uncensored-AD-IQ4_XS.gguf"],
    },
    ple: {
      repo: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
      file: "Qwen4-35B-A3B-Uncensored-AD-IQ4_XS-00002-of-00002.gguf",
      revision: ATOMICCHAT_REVISION,
      size: 12800286912,
      sha256: "e9fc67c0527a3c4f3e38f58da39378a276bd32f9b4583968964c75e45ac0b1f4",
      localName: "Qwen4-35B-A3B-Uncensored-AD-IQ4_XS-r2-00002-of-00002.gguf",
    },
    wholeName: "Qwen4-35B-A3B-Uncensored-AD-IQ4_XS-r2.gguf",
    mmproj: QWEN4_MMPROJ,
    mtp: true,
    mtpDraftMax: 2,
    moe: true,
    recommendedVramGb: 16,
    minVramGb: 15,
    kvKiBPerToken: 15,
    sampling: QWEN_SAMPLING,
    ompCompat: QWEN_COMPAT,
    reasoningEfforts: ["low", "high", "xhigh"],
  },
  {
    id: "qwen4-35b-a3b-uncensored-12",
    label: "Qwen4 35B-A3B non censuré — 12 Go (32 Go RAM)",
    technical: "AtomicChat · Qwen4 35B-A3B Uncensored (MoE + Engram) · AD-IQ3_S",
    description: "Répond aussi aux demandes que les autres modèles refusent. Hybride VRAM + RAM (64K de contexte, 32 Go de RAM requis).",
    // Measured 2026-12-04 on RTX 4090 (b12977, 12 GB sim, MTP depth 2, 64K ctx):
    // 54-66 tok/s (57.2% MTP), 29/42 layers overflowing, Tetris first-shot clean (0 JS errors).
    main: {
      repo: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
      file: "Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00001-of-00002.gguf",
      revision: ATOMICCHAT_REVISION,
      size: 19568091424,
      sha256: "01b51176e0db57c35c32a3c4b82f7119fb02a32f7a0f81fdfc7ff222693cb75f",
      localName: "Qwen4-35B-A3B-Uncensored-AD-IQ3_S-r2-00001-of-00002.gguf",
      replaces: ["Qwen4-35B-A3B-Uncensored-AD-IQ3_S.gguf"],
    },
    ple: {
      repo: "AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF",
      file: "Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00002-of-00002.gguf",
      revision: ATOMICCHAT_REVISION,
      size: 11520258240,
      sha256: "49b857ad091ade192fedea77effbb613853803ec78cfef2a021d0502106ad089",
      localName: "Qwen4-35B-A3B-Uncensored-AD-IQ3_S-r2-00002-of-00002.gguf",
    },
    wholeName: "Qwen4-35B-A3B-Uncensored-AD-IQ3_S-r2.gguf",
    mmproj: QWEN4_MMPROJ,
    mtp: true,
    mtpDraftMax: 2,
    moe: true,
    recommendedVramGb: 12,
    minVramGb: 11,
    minRamGb: 28,
    kvKiBPerToken: 15,
    sampling: QWEN_SAMPLING,
    ompCompat: QWEN_COMPAT,
    reasoningEfforts: ["low", "high", "xhigh"],
  },
  {
    id: "swift15-27b-uncensored-16",
    label: "Swift 1.5 non censuré — 16 Go",
    technical: "ajgazin · Swift 1.5 abliterated (Qwen3.8 27B) · RCO IQ3_XXS",
    description: "Répond aussi aux demandes que les autres modèles refusent.",
    // Same size and tensor layout as the 16 GB Swift above, so the same context. UD-IQ3_XXS
    // reads a bit closer to the original but is 0.5 GB bigger: ~16K context instead of ~30K
    // on a 16 GB card that drives the screen, with vision.
    main: {
      repo: "ajgazin/Swift-1.5-Qwen3.8-27B-Uncensored-Dynamic-MTP-GGUF",
      file: "RCO/Swift-1.5-Qwen3.8-27B-Uncensored-Dynamic-MTP-RCO-IQ3_XXS.gguf",
      revision: "540448475b2a84843fa2a54fcfd9c888de8a99ca",
      size: 10442827392,
      sha256: "e13d3e7400b6c7f980ebd30c0edd6be43eb1865b50be8562a9db042706c7d803",
      localName: "Swift-1.5-Qwen3.8-27B-Uncensored-Dynamic-MTP-RCO-IQ3_XXS.gguf",
    },
    // Abliteration edits the language model only: Swift's own projector reads images for it.
    mmproj: SWIFT_MMPROJ,
    mtp: true,
    recommendedVramGb: 16,
    minVramGb: 13,
    kvKiBPerToken: 45,
    sampling: QWEN_SAMPLING,
    ompCompat: QWEN_COMPAT,
    reasoningEfforts: ["low", "medium", "xhigh"],
  },
  {
    id: "qwen4-35b-a3b-mac24-uncensored",
    label: "Qwen4 35B-A3B non censuré — Mac 24 Go",
    technical: "Unsloth UD-IQ2_S + LoRA AtomicChat 1.8 (102 Mo) · sans vision",
    description: "Répond aussi aux demandes que les autres modèles refusent. Partage les poids de Qwen4 Mac 24 Go (+102 Mo seulement, ~52 tok/s sur M6 24 Go).",
    // Measured 2026-12-08 by tester on Mac mini M6 24 GB: ~52 tok/s write, 375 tok/s read, 0 refusals.
    main: QWEN4_IQ2_MAIN,
    ple: QWEN4_ENGRAM,
    lora: ATOMICCHAT_LORA,
    appleOnly: true,
    mtp: true,
    mtpDraftMax: 2,
    moe: true,
    recommendedVramGb: 16,
    minVramGb: 15,
    kvKiBPerToken: 15,
    sampling: QWEN_SAMPLING,
    ompCompat: QWEN_COMPAT,
    reasoningEfforts: ["low", "high", "xhigh"],
  },
  // --- Basalt, RTX 50 only: hidden on any other card, one of them recommended on 16 GB (BASALT_RECOMMENDED). ---
  ...basaltModels({
    sampling: MUSE_GLIMMER_SAMPLING,
    ompCompat: MUSE_GLIMMER_COMPAT,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    adviseHighEffort: true,
  }),
];

const PLAYWRIGHT_LIGHT_TOOLS = [
  "browser_navigate",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_press_key",
  "browser_take_screenshot",
  "browser_console_messages",
  "browser_evaluate",
  "browser_close",
];

// Exact versions: `@latest` would run whatever was published last, untested, on every agent start.
export const MCPS: CatalogMcp[] = [
  {
    id: "playwright-light",
    label: "Navigateur léger (Playwright Light)",
    description:
      "9 outils essentiels (ouvrir, lire, cliquer, taper, touches, capture, console, JS, fermer). Conseillé en local : 3× moins de contexte que la version complète.",
    tokens: 2200,
    enabledByDefault: false,
    requires: "npx",
    command: "npx",
    args: ["-y", "@playwright/mcp@0.0.85", "--allow-unrestricted-file-access"],
    allowedTools: PLAYWRIGHT_LIGHT_TOOLS,
  },
  {
    id: "playwright",
    label: "Navigateur complet (Playwright)",
    description:
      "Tous les 25 outils Playwright (onglets, réseau, drag & drop, upload, émulation…). Plus gourmand en contexte ; à activer seulement si la version légère ne suffit pas.",
    tokens: 6500,
    enabledByDefault: false,
    requires: "npx",
    command: "npx",
    args: ["-y", "@playwright/mcp@0.0.85", "--allow-unrestricted-file-access"],
  },
  {
    id: "chrome-devtools",
    label: "Chrome DevTools",
    description: "Inspecte une page dans Chrome : console, réseau, performances. Pour déboguer un site ; à ne pas cumuler avec Playwright.",
    tokens: 900,
    enabledByDefault: false,
    requires: "npx",
    command: "npx",
    // --isolated: own temporary profile. Without it the MCP refuses to start as soon
    // as another chrome-devtools session holds the shared profile (seen in agent tests).
    args: ["-y", "chrome-devtools-mcp@1.13.0", "--isolated"],
  },
  {
    id: "context7",
    label: "Documentation (Context7)",
    description: "Donne à l'agent la doc à jour des librairies.",
    tokens: 500,
    enabledByDefault: false,
    requires: "npx",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp@4.7.0"],
  },
];

/** Measured 2026-12-01: OMP 19.1.1 lean profile (8 tools, --no-lsp, --no-extensions), first request on Qwen3.8. */
export const OMP_BASE_TOKENS = 5500;
/** Paseo's own MCP (agent orchestration tools). */
export const PASEO_TOOLS_TOKENS = 3000;

export function findModel(id: string | null): CatalogModel | undefined {
  return MODELS.find((m) => m.id === id);
}
