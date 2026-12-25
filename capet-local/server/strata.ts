import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { paths } from "./paths";
import { STRATA_ENGINE_EXE } from "./runtime";

/**
 * Strata: a Python launcher (carried by its archive) that serves the OpenAI API and starts the
 * CUDA engine as a child, inside a job object that ends with it. engine.ts drives the launcher
 * like any other engine; what only Strata needs is here.
 */

/** VRAM kept free on the card, other programs included. Both values measured on an RTX 4090. */
const VRAM_RESERVE_MIB = 1536;
const VRAM_RESERVE_STREAMING_MIB = 4096;

export function strataReserveMiB(streaming: boolean): number {
  return streaming ? VRAM_RESERVE_STREAMING_MIB : VRAM_RESERVE_MIB;
}

/**
 * Free RAM below which the model is refused. IQ2_XXS: about 10 GiB of experts stay off a 24 GB
 * card (12 next to OBS), plus 1.5 GiB of embeddings, and Windows must keep a few GiB.
 */
const MIN_FREE_RAM_GIB = 14;
const MIN_FREE_RAM_STREAMING_GIB = 16;
/** Share of the free RAM that Strata must not pin. */
const RAM_KEEP_SHARE = 0.54;
const RAM_KEEP_SHARE_STREAMING = 0.66;

/**
 * STRATA_RAM_KEEP_GIB, the only setting that holds Strata's RAM back: without it the launcher pins
 * all but 2 GiB of what is free, and the PC runs out while loading. (`--ram-gib` in the arguments is
 * replaced by the launcher.) The engine then takes some more, unpinned, so the share kept is large.
 * 32 GB PC, ~26 GiB free: 14, and 17 next to OBS, the two values measured, at about the same speed.
 * Null: not enough free RAM to load at all.
 */
export function strataRamKeepGib(totalGib: number, freeGib: number, streaming: boolean): number | null {
  const free = Math.min(freeGib, totalGib);
  if (free < (streaming ? MIN_FREE_RAM_STREAMING_GIB : MIN_FREE_RAM_GIB)) return null;
  const floor = Math.min(Math.max(8, totalGib / 8), free * RAM_KEEP_SHARE_STREAMING);
  return Math.round(Math.max(floor, free * (streaming ? RAM_KEEP_SHARE_STREAMING : RAM_KEEP_SHARE)));
}

export function strataRamProblem(freeGib: number, streaming: boolean): string {
  const needed = streaming ? MIN_FREE_RAM_STREAMING_GIB : MIN_FREE_RAM_GIB;
  return (
    `Pas assez de RAM libre pour ce modèle : il en faut au moins ${needed} Go, il en reste ${freeGib.toFixed(1).replace(".", ",")}. ` +
    "Ferme quelques applications (navigateur, jeux), puis relance le modèle."
  );
}

/**
 * More VRAM than any card has. As « min_free_vram_mib », which the launcher only reads when it
 * loads its model AGAIN, it answers 503 instead of starting a dead engine by itself with the RAM
 * figures of the first launch. The plugin sees it and loads with new ones (engine.ts, checkStrata).
 */
const NEVER_RELOAD_MIB = 16 * 1024 * 1024;

/** Everything Strata writes: run config, converted tokenizer, its own state. Under `runtime`, which the uninstaller removes. */
const stateDir = join(paths.runtime, "strata-data");
const configFile = join(stateDir, "config.json");
const tokenizerDir = join(stateDir, "tokenizer-serve");
/** The engine's own log. The launcher's output goes to strata.log, like the other engines. */
export const STRATA_ENGINE_LOG = join(paths.logs, "strata-engine.log");

export interface StrataLaunch {
  /** The launcher's Python (findServerExe). */
  python: string;
  model: string;
  /** DMTP5 draft, or null without speculative decoding. */
  draft: string | null;
  /** The Hugging Face tokenizer.json: the launcher converts it on the first start. */
  tokenizer: string;
  ctx: number;
  reserveMiB: number;
  /** Card number of nvidia-smi, or null when the PC has only one. */
  gpu: number | null;
}

/** The launcher knows these weights by their file name: under another one, STRATA_RAM_KEEP_GIB would be ignored. */
const KNOWN_WEIGHTS = /^nemochonk.*gsq-rco.*\.gguf$/i;

/** Write the run config of this launch. Returns the launcher's arguments. */
export function writeStrataConfig(launch: StrataLaunch, port: number): string[] {
  if (!KNOWN_WEIGHTS.test(basename(launch.model))) {
    throw new Error(`le fichier « ${basename(launch.model)} » doit garder son nom d'origine (NemoChonk…GSQ-RCO….gguf)`);
  }
  const app = strataAppDir(launch.python);
  const engineDir = join(dirname(app), "engine");
  // The launcher looks for `tokenizer/tokenizer.json` next to the folder it converts into, and
  // brings the chat template itself.
  const source = join(stateDir, "tokenizer", "tokenizer.json");
  mkdirSync(dirname(source), { recursive: true });
  if (!existsSync(source) || statSync(source).size !== statSync(launch.tokenizer).size) {
    copyFileSync(launch.tokenizer, source);
    rmSync(tokenizerDir, { recursive: true, force: true });
  }
  // The launcher only appends to it.
  rmSync(STRATA_ENGINE_LOG, { force: true });
  const config = {
    exe: join(engineDir, STRATA_ENGINE_EXE),
    args: [
      "--model", launch.model,
      "--ctx", String(launch.ctx),
      "--vram-reserve-mib", String(launch.reserveMiB),
      ...(launch.draft ? ["--dmtp5", launch.draft] : []),
      // On by default since 0.1.96: conversations parked in RAM, which these weights already fill.
      // Going back to a long text was not faster with it (3.7 s either way).
      "--conversation-cache-mib", "0",
    ],
    cwd: engineDir,
    tokenizer: tokenizerDir,
    model_name: basename(launch.model, ".gguf").toLowerCase(),
    arch: "nemochonk",
    family: "nemochonk",
    backend: "cuda",
    log: STRATA_ENGINE_LOG,
    lib_dirs: [],
    port,
    // The launcher's own drafters. DMTP5 is asked for by its file, below.
    drafting: "off",
    vram_reserve_mib: launch.reserveMiB,
    min_free_vram_mib: NEVER_RELOAD_MIB,
    ...(launch.draft ? { nemochonk_dmtp5: launch.draft } : {}),
    ...(launch.gpu !== null ? { gpu: launch.gpu } : {}),
  };
  writeFileSync(configFile, JSON.stringify(config, null, 2));
  return [
    join(app, "serve", "server.py"),
    "--engine", "strata",
    "--config", configFile,
    "--host", "127.0.0.1",
    "--port", String(port),
    "--any-model",
    "--offline",
  ];
}

/** Folder the launcher runs from: `<app>/python/python.exe`. */
export function strataAppDir(python: string): string {
  return dirname(dirname(python));
}

/** The key goes through the environment: a command line can be read by every program of the PC. */
export function strataEnv(key: string, ramKeepGib: number, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    // Settings of another Strata or Python install must not reach this one. The launcher's state
    // (%LOCALAPPDATA%\Strata) moves to the plugin's folder: a Strata the user has stays untouched.
    if (!/^(STRATA_|NCX_|PYTHON|LOCALAPPDATA$)/i.test(name)) env[name] = value;
  }
  return Object.assign(env, {
    LOCALAPPDATA: stateDir,
    PYTHONIOENCODING: "utf-8",
    PYTHONNOUSERSITE: "1",
    STRATA_API_KEY: key,
    STRATA_PROFILE_DIR: join(stateDir, "profiles"),
    STRATA_RAM_KEEP_GIB: String(ramKeepGib),
  });
}

/** What the engine wrote since this launch: its errors never reach the launcher's output in full. */
export function strataEngineLog(): string {
  try {
    return readFileSync(STRATA_ENGINE_LOG, "utf8");
  } catch {
    return "";
  }
}

/** The engine's own last words, or null: the launcher adds its lines ([strata]) around them. */
export function strataFailure(): string | null {
  const own = strataEngineLog().split(/\r?\n/).filter((line) => line.trim() && !line.startsWith("[strata]")).at(-1);
  return own ? own.replace(/^\[\w+\]\s*/, "").trim().slice(0, 300) : null;
}

/** A tokenizer whose conversion was cut short would fail every start: converted again next time. */
export function dropStrataTokenizer(): void {
  try {
    rmSync(tokenizerDir, { recursive: true, force: true });
  } catch {
    // Rebuilt or reported by the next start.
  }
}

/** Process that uses the card: the launcher's child, not the launcher. */
export async function strataEnginePid(launcherPid: number): Promise<number | null> {
  try {
    const { stdout } = await execCommand(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${launcherPid} AND Name='${STRATA_ENGINE_EXE}'").ProcessId`],
      { timeout: 8000 },
    );
    const pid = Number(stdout.trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}
