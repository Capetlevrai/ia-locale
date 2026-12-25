import { execCommand } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { chmodSync, createReadStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isRocm, ORTARIA_RUNTIME, ROCM, RUNTIME, STRATA_RUNTIME, type CatalogModel, type RuntimeVariant } from "./catalog";
import { basaltExe, isBasaltEntry } from "./basalt-install";
import { BASALT_RUNTIME } from "./basalt-catalog";
import { isRunning, jobProgress, startJob } from "./download";
import { EXE, IS_MAC, IS_WINDOWS, paths } from "./paths";

const JOB_KEY = "runtime";
const ORTARIA_JOB_KEY = "runtime-ortaria";
export const STRATA_JOB_KEY = "runtime-strata";
const SERVER = `llama-server${EXE}`;
const ORTARIA_SERVER = `ds4-server${EXE}`;
const ORTARIA_REQUIRED_FILES = [ORTARIA_SERVER, "cublas64_13.dll", "cublasLt64_13.dll", join("assets", "hotlist.txt")];
/** The launcher in `app`, the engine it starts in `engine`: both archives are flat. */
const STRATA_LAUNCHER = join("app", "python", "python.exe");
export const STRATA_ENGINE_EXE = "strata-nemochonk.exe";
const STRATA_REQUIRED_FILES = [
  STRATA_LAUNCHER,
  join("app", "serve", "server.py"),
  join("engine", STRATA_ENGINE_EXE),
  join("engine", "cublas64_13.dll"),
  join("engine", "cublasLt64_13.dll"),
];
const WINDOWS_TAR = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");

/** Where the engine of this variant is published. */
function source(variant: RuntimeVariant): { repo: string; tag: string } {
  return isRocm(variant) ? ROCM : RUNTIME;
}

function runtimeDir(variant: RuntimeVariant): string {
  return join(paths.runtime, `${source(variant).tag}-${variant}`);
}

export function runtimeLabel(variant: RuntimeVariant, preferredTag?: string, engineType?: CatalogModel["engine"], glimmer = false): string {
  if (glimmer) return `Ortaria Glimmer (${variant.toUpperCase()})`;
  if (engineType === "basalt") return `Basalt ${BASALT_RUNTIME.tag}`;
  if (engineType === "ortaria") return `Ortaria ds4-server (${preferredTag ?? variant.toUpperCase()})`;
  if (engineType === "strata") return `Strata ${STRATA_RUNTIME.dirName.replace("strata-", "")} (CUDA)`;
  if (preferredTag) return `llama.cpp ${preferredTag} (${variant.toUpperCase()})`;
  if (isRocm(variant)) return `llama.cpp ROCm ${ROCM.tag} (AMD)`;
  return `llama.cpp ${RUNTIME.tag} (${variant.toUpperCase()})`;
}

function cudaVersionOf(entry: string, prefix: string): number {
  const m = entry.slice(prefix.length).match(/^(\d+(?:\.\d+)?)/);
  return m ? Number.parseFloat(m[1]) : 0;
}

function hasOrtariaBundle(dir: string): boolean {
  return ORTARIA_REQUIRED_FILES.every((rel) => existsSync(join(dir, rel)));
}

function hasStrataBundle(dir: string): boolean {
  return STRATA_REQUIRED_FILES.every((rel) => existsSync(join(dir, rel)));
}

/** Path to llama-server (or ds4-server for Ortaria, the launcher's Python for Strata) for this GPU, or null when not installed.
 *  When `preferredTag` is set (e.g. "ortaria-win-v1" or "pr35028"), looks in `paths.runtime`. */
export function findServerExe(variant: RuntimeVariant, preferredTag?: string, engineType: CatalogModel["engine"] = "llama"): string | null {
  if (engineType === "strata") {
    const dir = join(paths.runtime, preferredTag ?? STRATA_RUNTIME.dirName);
    return hasStrataBundle(dir) ? join(dir, STRATA_LAUNCHER) : null;
  }
  if (engineType === "basalt") return basaltExe();
  if (engineType === "ortaria") {
    const override = process.env.CAPET_ORTARIA_BIN?.trim();
    if (override && existsSync(override)) return override;
    const tag = preferredTag ?? ORTARIA_RUNTIME.dirName;
    for (const dir of [join(paths.runtime, tag), join(paths.runtime, `${tag}-${variant}`)]) {
      if (hasOrtariaBundle(dir)) return join(dir, ORTARIA_SERVER);
    }
    return null;
  }
  if (preferredTag) {
    const exact = join(paths.runtime, `${preferredTag}-${variant}`, SERVER);
    if (existsSync(exact)) return exact;
    if (variant.startsWith("cuda-") && existsSync(paths.runtime)) {
      const prefix = `${preferredTag}-cuda-`;
      const match = readdirSync(paths.runtime)
        .filter((entry) => entry.startsWith(prefix))
        .sort((a, b) => cudaVersionOf(b, prefix) - cudaVersionOf(a, prefix))
        .find((entry) => existsSync(join(paths.runtime, entry, SERVER)));
      if (match) return join(paths.runtime, match, SERVER);
    }
    return null;
  }
  const exe = join(runtimeDir(variant), SERVER);
  return existsSync(exe) ? exe : null;
}

/** Strata engines of other versions. Not `strata-data`, which holds the launcher's state. */
function otherStrataDirs(): string[] {
  if (!existsSync(paths.runtime)) return [];
  return readdirSync(paths.runtime)
    .filter((entry) => /^strata-\d/.test(entry) && entry !== STRATA_RUNTIME.dirName)
    .map((entry) => join(paths.runtime, entry));
}

/** An older Strata: it keeps serving until the version this plugin wants is installed. */
export function olderStrataExe(): string | null {
  const dir = otherStrataDirs().filter(hasStrataBundle).sort().at(-1);
  return dir ? join(dir, STRATA_LAUNCHER) : null;
}

/**
 * Remove the other Strata versions (0.9 GB each) once this one is installed. Renamed first: Windows
 * refuses it while the engine runs, where a plain delete would take half its files away.
 */
export function dropOlderStrata(): void {
  if (!hasStrataBundle(join(paths.runtime, STRATA_RUNTIME.dirName))) return;
  for (const dir of otherStrataDirs()) {
    try {
      const gone = dir.endsWith(".old") ? dir : `${dir}.old`;
      if (gone !== dir) renameSync(dir, gone);
      rmSync(gone, { recursive: true, force: true });
    } catch {
      // Still running: at the next load.
    }
  }
}

export function runtimeDownload() {
  return jobProgress(JOB_KEY);
}

export function ortariaRuntimeDownload() {
  return jobProgress(ORTARIA_JOB_KEY);
}

export function strataRuntimeDownload() {
  return jobProgress(STRATA_JOB_KEY);
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function installOrtariaRuntime(): Promise<void> {
  if (!IS_WINDOWS || process.arch !== "x64") {
    throw new Error("Le moteur Ortaria Turbo est uniquement disponible sous Windows x64 NVIDIA.");
  }
  const dir = join(paths.runtime, ORTARIA_RUNTIME.dirName);
  if (hasOrtariaBundle(dir)) return;

  const staging = join(paths.runtime, "_download_ortaria");
  mkdirSync(staging, { recursive: true });
  const zipDest = join(staging, ORTARIA_RUNTIME.asset);
  // startJob skips existing destinations: verify any leftover archive before reusing it.
  if (existsSync(zipDest)) {
    const actual = await sha256File(zipDest).catch(() => "");
    if (actual !== ORTARIA_RUNTIME.sha256) rmSync(zipDest, { force: true });
  }

  const url = `https://github.com/${ORTARIA_RUNTIME.repo}/releases/download/${ORTARIA_RUNTIME.tag}/${ORTARIA_RUNTIME.asset}`;
  await startJob(
    ORTARIA_JOB_KEY,
    "Moteur Ortaria Turbo (CUDA)",
    [{ url, dest: zipDest, size: ORTARIA_RUNTIME.size, sha256: ORTARIA_RUNTIME.sha256 }],
    async () => {
      const tmpDir = join(paths.runtime, `${ORTARIA_RUNTIME.dirName}.tmp`);
      rmSync(tmpDir, { recursive: true, force: true });
      mkdirSync(tmpDir, { recursive: true });
      await execCommand(WINDOWS_TAR, ["-xf", zipDest, "-C", tmpDir], { timeout: 300_000 });
      if (!hasOrtariaBundle(tmpDir)) {
        rmSync(tmpDir, { recursive: true, force: true });
        throw new Error("Archive Ortaria incomplète (ds4-server.exe, cuBLAS 13 ou hotlist.txt manquant).");
      }
      rmSync(dir, { recursive: true, force: true });
      renameSync(tmpDir, dir);
      rmSync(staging, { recursive: true, force: true });
    },
  );

  const progress = jobProgress(ORTARIA_JOB_KEY);
  if (progress?.state !== "done" || !hasOrtariaBundle(dir)) {
    throw new Error(progress?.error ?? "L'installation du moteur Ortaria Turbo a échoué.");
  }
}

/** Strata: launcher and engine, each checked, unpacked side by side in a folder of their own. */
export async function installStrataRuntime(): Promise<void> {
  if (!IS_WINDOWS || process.arch !== "x64") {
    throw new Error("Le moteur Strata est uniquement proposé sous Windows x64 avec une carte NVIDIA.");
  }
  const dir = join(paths.runtime, STRATA_RUNTIME.dirName);
  if (hasStrataBundle(dir)) return;

  const staging = join(paths.runtime, "_download_strata");
  mkdirSync(staging, { recursive: true });
  const { launcher, engine } = STRATA_RUNTIME;
  const archives = [{ ...launcher, folder: "app" }, { ...engine, folder: "engine" }].map((archive) => ({
    ...archive,
    url: `https://github.com/${STRATA_RUNTIME.repo}/releases/download/${STRATA_RUNTIME.tag}/${archive.asset}`,
    dest: join(staging, archive.asset),
  }));
  // startJob skips existing destinations: verify any leftover archive before reusing it. Not while
  // the job runs: it may be unpacking them.
  if (!isRunning(STRATA_JOB_KEY)) {
    for (const { dest, sha256 } of archives) {
      if (existsSync(dest) && (await sha256File(dest).catch(() => "")) !== sha256) rmSync(dest, { force: true });
    }
  }
  await startJob(
    STRATA_JOB_KEY,
    "Moteur Strata (CUDA)",
    archives.map(({ url, dest, size, sha256 }) => ({ url, dest, size, sha256 })),
    async () => {
      const tmpDir = `${dir}.tmp`;
      rmSync(tmpDir, { recursive: true, force: true });
      for (const { dest, folder } of archives) {
        mkdirSync(join(tmpDir, folder), { recursive: true });
        await execCommand(WINDOWS_TAR, ["-xf", dest, "-C", join(tmpDir, folder)], { timeout: 600_000 });
      }
      if (!hasStrataBundle(tmpDir)) {
        rmSync(tmpDir, { recursive: true, force: true });
        throw new Error("Archive Strata incomplète (lanceur, moteur ou cuBLAS 13 manquant).");
      }
      rmSync(dir, { recursive: true, force: true });
      renameSync(tmpDir, dir);
      rmSync(staging, { recursive: true, force: true });
    },
  );

  const progress = strataRuntimeDownload();
  if (progress?.state !== "done" || !hasStrataBundle(dir)) {
    throw new Error(progress?.error ?? "L'installation du moteur Strata a échoué.");
  }
  dropOlderStrata();
}

/** Asset sizes from the GitHub release, so progress covers both archives from the start. */
async function assetSizes(repo: string, tag: string): Promise<Map<string, number>> {
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${tag}`);
    const release = (await res.json()) as { assets?: { name: string; size: number }[] };
    return new Map((release.assets ?? []).map((a) => [a.name, a.size]));
  } catch {
    return new Map();
  }
}

/**
 * Linux ROCm engines come as flat zip archives (llama-server at the top). Whatever unpacks
 * them on this PC: bsdtar (libarchive), unzip, or Python, which every distribution has.
 */
async function unzip(archive: string, dir: string): Promise<void> {
  const tools: [string, string[]][] = [
    ["bsdtar", ["-xf", archive, "-C", dir]],
    ["unzip", ["-q", "-o", archive, "-d", dir]],
    ["python3", ["-I", "-m", "zipfile", "-e", archive, dir]],
  ];
  let last: unknown = null;
  for (const [tool, args] of tools) {
    try {
      await execCommand(tool, args, { timeout: 600_000 });
      return;
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`Impossible de décompresser ${archive} : installe unzip ou bsdtar (${last instanceof Error ? last.message : String(last)})`);
}

export async function installRuntime(variant: RuntimeVariant): Promise<void> {
  const dir = runtimeDir(variant);
  const staging = join(paths.runtime, "_download");
  mkdirSync(staging, { recursive: true });
  const { repo, tag } = source(variant);
  const sizes = await assetSizes(repo, tag);
  const files = RUNTIME.assets(variant).map((name) => ({
    url: `https://github.com/${repo}/releases/download/${tag}/${name}`,
    dest: join(staging, name),
    size: sizes.get(name),
    // A third-party build: only the archive this version was checked with.
    sha256: isRocm(variant) ? ROCM.archive(variant).sha256 : undefined,
  }));

  return startJob(JOB_KEY, "Moteur llama.cpp", files, async () => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const file of files) {
      // Windows ships bsdtar, which reads the flat zip archives. The Linux and macOS
      // archives keep everything in one top folder (llama-<tag>/): drop it.
      // Full path: with Git's Unix tools first in PATH, "tar.exe" is GNU tar, which reads
      // "C:\..." as a remote host ("Cannot connect to C: resolve failed").
      if (IS_WINDOWS) await execCommand(WINDOWS_TAR, ["-xf", file.dest, "-C", dir], { timeout: 300_000 });
      else if (file.dest.endsWith(".zip")) await unzip(file.dest, dir);
      else await execCommand("tar", ["-xzf", file.dest, "-C", dir, "--strip-components=1"], { timeout: 300_000 });
    }
    // A zip keeps no Unix permissions once unpacked by Python: the engine must stay runnable.
    if (!IS_WINDOWS) for (const name of readdirSync(dir)) if (name.startsWith("llama-") || name.startsWith("ggml-")) chmodSync(join(dir, name), 0o755);
    if (!existsSync(join(dir, SERVER))) {
      const nested = readdirSync(dir).find((entry) => existsSync(join(dir, entry, SERVER)));
      if (!nested) throw new Error(`${SERVER} introuvable dans l'archive`);
      throw new Error(`Archive inattendue : moteur dans ${nested}`);
    }
    // A quarantine mark (copied by hand from a browser download) blocks unsigned binaries.
    if (IS_MAC) await execCommand("xattr", ["-dr", "com.apple.quarantine", dir], { timeout: 30_000 }).catch(() => {});
    rmSync(staging, { recursive: true, force: true });
    // An engine of another llama.cpp version is never used again: about 1 GB each. One still
    // running (Windows locks its files) stays until the next engine install.
    for (const entry of readdirSync(paths.runtime)) {
      if (entry.startsWith(`${RUNTIME.tag}-`) || entry.startsWith(`${ROCM.tag}-`) || entry.startsWith("pr35028-") || entry.startsWith("ortaria-") || entry === "_download_ortaria" || entry.startsWith("strata-") || entry === "_download_strata" || isBasaltEntry(entry)) continue;
      try {
        rmSync(join(paths.runtime, entry), { recursive: true, force: true });
      } catch {
        // Only disk space.
      }
    }
  });
}
