// Basalt (github.com/jesdga95/basalt, MIT): an engine for NVIDIA Blackwell cards. What it runs
// on, where it comes from, and the Muse Glimmer 1.5 packs offered with it. The rest is in
// basalt.ts (launch, stop, fallback) and basalt-install.ts.

import type { GpuInfo } from "../shared/rpc";
import type { CatalogModel, HfFile } from "./catalog";

/**
 * The one pack recommended without being asked for, and where: the only one we ran for real, on
 * the only size of card we ran it on. `vramGb` is rounded, as every tier is. `minRamGb` is what
 * the llama.cpp Muse Glimmer that takes over asks for, and Basalt itself commits about 18 GB.
 * Everywhere else Basalt stays an option, listed last. null: an option everywhere.
 */
export const BASALT_RECOMMENDED: { id: string; vramGb: number; minRamGb: number } | null = {
  id: "muse-glimmer-1.5-30b-basalt-16",
  vramGb: 16,
  minRamGb: 24,
};

/**
 * Systems Basalt is offered on. Linux: upstream publishes builds, but nobody here ran one, no
 * archive is pinned below and stopping the process tree there is not written. Not tried: off.
 */
const SYSTEMS: Record<string, boolean> = { "win32-x64": true, "linux-x64": false };

/** The x64 archive holds sm_120 kernels only: RTX 50 and RTX PRO Blackwell. DGX/RTX Spark (12.1) is refused. */
const COMPUTE_CAP = 12.0;
/** CUDA 13 needs the R580 driver branch or a later one. */
const MIN_DRIVER = 580;

export function basaltEligible(
  card: Pick<GpuInfo, "vendor" | "computeCap" | "driverMajor" | "index"> | null,
  platform: string = process.platform,
  arch: string = process.arch,
): boolean {
  if (!SYSTEMS[`${platform}-${arch}`]) return false;
  if (card?.vendor !== "nvidia" || card.index < 0) return false;
  return card.computeCap === COMPUTE_CAP && (card.driverMajor ?? 0) >= MIN_DRIVER;
}

/** The pack to recommend on this PC, or null: the usual llama.cpp choice then stands. */
export function basaltRecommended(card: GpuInfo | null, ramGb: number, eligible = basaltEligible(card)): string | null {
  const pick = BASALT_RECOMMENDED;
  if (!pick || !card || !eligible) return null;
  return Math.round(card.vramTotalMiB / 1024) === pick.vramGb && ramGb >= pick.minRamGb ? pick.id : null;
}

/** One way to load a pack: context, VRAM that must stay free, DFlash-2 or not. */
export interface BasaltStep {
  ctx: number;
  reserveMiB: number;
  dflash: boolean;
}

const K = 1024;

/**
 * The one table to tune. Ways to load a pack, best first: DFlash-2 comes before the context (it
 * makes answers faster), so it is only dropped at the end. basalt.ts leaves out
 * the steps the VRAM free at that moment can't hold, then tries at most MAX_TRIES.
 *
 * Measured on an RTX 5080 Laptop driving its own screen (about 15.3 GiB free, v0.11.0, int8,
 * vision dynamic, short conversations). 3.00 bits: 64K/300 is right at the limit, it loaded
 * once and was refused another time for 11 MiB (needs 1957, 1946 available); 48K/300 loads
 * then: ~65 tok/s in conversation and 148 in code, 1059 MiB free at the lowest, against 41 for
 * 64K without DFlash. 64K/1024 and 128K/1024 don't; without DFlash, 128K/1024 and 32K/2560 load. 2.50 bits:
 * 128K/1024 and 64K/1024 load. 16K of context are worth ~110 MiB, so below 64K the reserve
 * stays at 300: 32K/512 would only save 9 MiB on 64K/300. A full 64K was read with DFlash
 * (695 MiB free at the lowest) and without (2793). Still to measure: OBS really recording.
 */
export const BASALT_STEPS: { alone: BasaltStep[]; streaming: BasaltStep[] } = {
  alone: [
    { ctx: 128 * K, reserveMiB: 1024, dflash: true },
    { ctx: 64 * K, reserveMiB: 1024, dflash: true },
    { ctx: 64 * K, reserveMiB: 300, dflash: true },
    { ctx: 48 * K, reserveMiB: 300, dflash: true },
    { ctx: 32 * K, reserveMiB: 300, dflash: true },
    { ctx: 64 * K, reserveMiB: 1024, dflash: false },
  ],
  // OBS, Streamlabs: a larger reserve for the encoder and the browser sources. Safe, not tuned.
  streaming: [
    { ctx: 64 * K, reserveMiB: 2560, dflash: true },
    { ctx: 32 * K, reserveMiB: 2560, dflash: false },
  ],
};

export const BASALT_RUNTIME = {
  tag: "v0.11.0",
  dirName: "basalt-v0.11.0",
  archives: [
    {
      name: "basalt.zip",
      url: "https://github.com/jesdga95/basalt/releases/download/v0.11.0/basalt-v0.11.0-windows-x64.zip",
      size: 106434979,
      sha256: "9858b53058cb57808cb44b49049cc90360767dee3efe430eceeefa06fdb1db65",
    },
    {
      name: "uv.zip",
      url: "https://github.com/astral-sh/uv/releases/download/0.14.0/uv-x86_64-pc-windows-msvc.zip",
      size: 15809813,
      sha256: "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f",
    },
    {
      // CUDA 13.0.2, the toolkit the archive was built with. Basalt does not ship cuBLAS.
      name: "cublas.zip",
      url: "https://developer.download.nvidia.com/compute/cuda/redist/libcublas/windows-x86_64/libcublas-windows-x86_64-13.1.0.3-archive.zip",
      size: 403672823,
      sha256: "4ac4847bbe4f7709b244956fcfc32197a2954ee70b155cb67eebd9ee26f7e339",
    },
  ],
  /** Exact interpreter: uv 0.14.0 carries the SHA-256 of this build. Wheels are pinned by Basalt's uv.lock. */
  python: "cpython-3.14.11-windows-x86_64-none",
  /** Everything fetched: the three archives (502), then Python and its packages through uv (43). */
  sizeMb: 545,
} as const;

const STQ_REPO = "florian862-art/Muse-Glimmer-1.5-30B-STQ-Basalt";
const STQ_REVISION = "818129b0a2d06bfb4e2ac13562e4b2dcaf08b6d9";

function stq(bits: string, size: number, sha256: string): HfFile {
  const file = `Muse-Glimmer-1.5-30B-STQ-${bits}.basalt`;
  return { repo: STQ_REPO, file, revision: STQ_REVISION, size, sha256, localName: file };
}

/** Uncensored: the 3.00-bit pack above with 104 of its text tensors re-encoded, everything else byte for byte the same (its author's check). */
const UNCENSORED_3_BITS: HfFile = {
  repo: "Temproll/Muse-Glimmer-1.5-30B-Uncensored-STQ-Basalt",
  file: "Muse-Glimmer-1.5-30B-Uncensored-STQ-3.00bpw-Attn3.50.basalt",
  revision: "55ab54d50bd3ffe2973ef87dd60bf5f3f4cab165",
  size: 14886615095,
  sha256: "43e94352ccf078700ddb97bf75359169bf042cdcc1251cd7d4f359f91ef35fa9",
  localName: "Muse-Glimmer-1.5-30B-Uncensored-STQ-3.00bpw-Attn3.50.basalt",
};

const ONE_FILE = "Un seul fichier : modèle, vision et décodeur spéculatif DFlash-2.";

/** The DFlash-2 drafter on the card (1.74 GiB): not loaded when it is off. */
export const DRAFTER_MIB = 1782;

/**
 * Muse Glimmer 1.5 30B as STQ packs. `cardMiB`: what the pack's author states for the text
 * weights, plus the drafter. The vision tower waits in RAM.
 *
 * 24 and 32 GB share the 3.50-bit pack. Meta's NVFP4 release as a Basalt pack (17.98 GiB) is
 * left out: by Basalt's own table (docs/precision/museglimmer.md, KL divergence from the
 * full-precision model, lower is better) STQ 3.50 is closer to the original (0.0353 against
 * 0.0491) with less on the card (11.93 GiB of text weights against 14.59). Their figures,
 * not ours. The 8-bit release (30.14 GiB) leaves no room for a context on 32 GB.
 *
 * "Non essayé par nous" stays in a description until we have loaded that pack.
 */
export function basaltModels(family: Pick<CatalogModel, "sampling" | "ompCompat" | "reasoningEfforts" | "adviseHighEffort">): CatalogModel[] {
  const common = { mtp: false, engine: "basalt" as const, kvKiBPerToken: 6.9, ...family };
  const technical = (bits: string) => `Meta / florian862-art · Muse Glimmer 1.5 30B (dense + DFlash-2) · STQ ${bits} bits · moteur Basalt`;
  return [
    {
      ...common,
      id: "muse-glimmer-1.5-30b-basalt-24",
      label: "Muse Glimmer 1.5 30B Basalt — 24 et 32 Go",
      technical: technical("3,50"),
      description: `Pour les RTX 50, avec le moteur Basalt. ${ONE_FILE} Non essayé par nous.`,
      main: stq("3.50bpw-Attn4.00", 16449457670, "fe98f7c78d2a61eb1adf5f296472741af2b61e3b7bf3ca89992d68fcf751536a"),
      recommendedVramGb: 23,
      minVramGb: 18,
      basalt: { cardMiB: 13998 },
    },
    {
      ...common,
      id: "muse-glimmer-1.5-30b-basalt-16",
      label: "Muse Glimmer 1.5 30B Basalt — 16 Go",
      technical: technical("3,00"),
      description: `Pour les RTX 50, avec le moteur Basalt, tout sur la carte. ${ONE_FILE} Essayé sur une RTX 5080 Laptop. Avec OBS ouvert, contexte réduit et réponses plus lentes.`,
      main: stq("3.00bpw-Attn3.50", 14878690804, "5331df43e820378e271b54d5f964c0a4f6859ce45cc21c9a21c9a3fdf40182ed"),
      recommendedVramGb: 16,
      minVramGb: 15,
      basalt: { cardMiB: 12503 },
    },
    {
      ...common,
      id: "muse-glimmer-1.5-30b-basalt-16-obs",
      label: "Muse Glimmer 1.5 30B Basalt — 16 Go, plus de marge",
      technical: technical("2,50"),
      description: `Pour les RTX 50, avec le moteur Basalt. Plus compressé : laisse environ 1,5 Go de plus à OBS ou à l'écran. ${ONE_FILE} Essais en cours : contexte rempli et OBS pas encore mesurés.`,
      main: stq("2.50bpw-Attn3.00", 13305826627, "fcd33cf49ad1472da038bfe1ac203a44bf8358accbc50c67899dd73b681071ea"),
      recommendedVramGb: 16,
      minVramGb: 14,
      basalt: { cardMiB: 10998 },
    },
    {
      ...common,
      id: "muse-glimmer-1.5-30b-basalt-12",
      label: "Muse Glimmer 1.5 30B Basalt — 12 Go",
      technical: technical("2,00"),
      description: `Pour les RTX 50, avec le moteur Basalt. Très compressé : qualité en baisse. ${ONE_FILE} Sans relais : si Basalt ne démarre pas, aucun Muse Glimmer llama.cpp ne tient sur 12 Go. Non essayé par nous.`,
      main: stq("2.00bpw-Attn2.50", 11735059552, "6d146e1eaf01decb1660f032704699cd3129d6cff3f37e939eac5516821d038e"),
      recommendedVramGb: 12,
      minVramGb: 11,
      basalt: { cardMiB: 9503 },
    },
    {
      ...common,
      id: "muse-glimmer-1.5-30b-uncensored-basalt-16",
      label: "Muse Glimmer 1.5 30B non censuré Basalt — 16 Go",
      technical: "Temproll / OpenUncensored · Muse Glimmer 1.5 30B Uncensored (dense + DFlash-2) · STQ 3,00 bits · moteur Basalt",
      description: `Répond aussi aux demandes que les autres modèles refusent. Pour les RTX 50, avec le moteur Basalt, tout sur la carte. ${ONE_FILE} Essayé sur une RTX 5080 Laptop.`,
      main: UNCENSORED_3_BITS,
      recommendedVramGb: 16,
      minVramGb: 15,
      basalt: { cardMiB: 12511, standIns: ["muse-glimmer-1.5-30b-uncensored-24", "muse-glimmer-1.5-30b-uncensored-16"] },
    },
  ];
}
