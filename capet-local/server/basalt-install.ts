// Installs Basalt in paths.runtime: no administrator, no Python or CUDA on the PC beforehand,
// nothing written to the registry, the PATH or the user's own Python.

import { execCommand } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BASALT_RUNTIME } from "./basalt-catalog";
import { cancelJob, diskFree, jobProgress, startJob } from "./download";
import { IS_WINDOWS, paths } from "./paths";

export const BASALT_JOB = "runtime-basalt";
const STAGING = "_download_basalt";
const WINDOWS_TAR = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
/** Written last: a folder without it is an install that was cut short, never used. */
const READY = "capet-ready.json";
const CUBLAS = ["cublas64_13.dll", "cublasLt64_13.dll"];
/** Unpacked engine, cuBLAS, Python, its packages and uv's cache, before the clean-up (rounded up). */
const UNPACKED_BYTES = 1.5 * 1024 ** 3;

const REQUIRED = [
  join("bin", "basalt.exe"),
  ...CUBLAS.map((dll) => join("bin", dll)),
  join("serve", "server.py"),
  "uv.lock",
];

export function basaltDir(): string {
  return join(paths.runtime, BASALT_RUNTIME.dirName);
}

/** Entries of paths.runtime that installRuntime()'s clean-up must leave alone: a copy somebody made too. */
export function isBasaltEntry(entry: string): boolean {
  return entry.startsWith("basalt-") || entry === STAGING;
}

/** Path to basalt.exe, or null while the engine is not completely installed. */
export function basaltExe(dir = basaltDir()): string | null {
  if (!existsSync(join(dir, READY))) return null;
  if (![...REQUIRED, join(".venv", "Scripts", "python.exe")].every((file) => existsSync(join(dir, file)))) return null;
  return join(dir, "bin", "basalt.exe");
}

export function basaltRuntimeDownload() {
  return jobProgress(BASALT_JOB);
}

/**
 * uv confined to the engine's folder. Variables the user set for their own uv or Python are
 * dropped: an index, a config file or a PYTHONPATH of theirs would change what gets installed.
 */
export function uvEnv(dir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = cleanPythonEnv(base);
  return {
    ...env,
    UV_CACHE_DIR: join(dir, ".uv", "cache"),
    UV_PYTHON_INSTALL_DIR: join(dir, "python"),
    UV_PYTHON_BIN_DIR: join(dir, ".uv", "bin"),
    UV_PYTHON_CACHE_DIR: join(dir, ".uv", "python"),
    UV_TOOL_DIR: join(dir, ".uv", "tools"),
    UV_TOOL_BIN_DIR: join(dir, ".uv", "bin"),
    UV_CREDENTIALS_DIR: join(dir, ".uv", "credentials"),
    UV_PROJECT_ENVIRONMENT: join(dir, ".venv"),
    // uv registers the Pythons it installs in HKCU (PEP 514) and puts python3.x.exe in
    // ~/.local/bin unless told not to.
    UV_PYTHON_INSTALL_REGISTRY: "0",
    UV_PYTHON_INSTALL_BIN: "0",
    UV_PYTHON_PREFERENCE: "only-managed",
    UV_NO_CONFIG: "1",
    UV_NO_ENV_FILE: "1",
    UV_NO_PROGRESS: "1",
    // Copies, not links: the cache is deleted afterwards.
    UV_LINK_MODE: "copy",
  };
}

/** The environment without what would redirect Python or uv. */
export function cleanPythonEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (/^(UV_|PIP_|PYTHON|VIRTUAL_ENV|CONDA_)/i.test(name)) continue;
    env[name] = value;
  }
  return env;
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** Why the disk can't take the install, or null. `free` is null when it can't be read. */
export function basaltDiskProblem(free: number | null, missingBytes: number): string | null {
  if (free === null) return null;
  const needed = missingBytes + UNPACKED_BYTES;
  if (free >= needed) return null;
  const go = (bytes: number) => (bytes / 1024 ** 3).toFixed(1).replace(".", ",");
  return `Pas assez de place pour installer le moteur Basalt : il demande ${go(needed)} Go libres pendant l'installation, il en reste ${go(free)}.`;
}

let abort = new AbortController();

/** Stops the download, or the step under way: cancelJob alone only sees the downloads. */
export function cancelBasaltInstall(): void {
  abort.abort();
  cancelJob(BASALT_JOB);
}

async function run(what: string, command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout: number }): Promise<string> {
  try {
    return (await execCommand(command, args, { ...options, signal: abort.signal, maxBuffer: 16 * 1024 * 1024 })).stdout;
  } catch (error) {
    if (abort.signal.aborted) throw new Error("Annulé");
    const detail = ((error as { stderr?: string }).stderr || (error instanceof Error ? error.message : String(error))).trim();
    throw new Error(`Installation de Basalt : ${what} a échoué. ${detail.split(/\r?\n/).slice(-3).join(" ").slice(0, 400)}`);
  }
}

/**
 * Unpack into a temporary folder, give it its final name, then let uv build the Python
 * environment there: a virtual environment holds absolute paths and can't be moved. READY
 * is written once basalt.exe and its Python have both answered.
 */
async function unpack(staging: string): Promise<void> {
  const dir = basaltDir();
  const tmp = `${dir}.tmp`;
  const archive = (name: string) => join(staging, name);
  const proceed = () => {
    if (abort.signal.aborted) throw new Error("Annulé");
  };
  try {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  } catch {
    throw new Error("Installation de Basalt : son dossier est utilisé par un autre programme. Ferme-le (ou redémarre le PC), puis relance.");
  }
  mkdirSync(tmp, { recursive: true });
  const untar = (what: string, args: string[]) => run(what, WINDOWS_TAR, args, { timeout: 300_000 });
  await untar("la décompression du moteur", ["-xf", archive("basalt.zip"), "-C", tmp, "--strip-components=1"]);
  await untar("la décompression de uv", ["-xf", archive("uv.zip"), "-C", tmp, "uv.exe"]);
  await untar("la décompression de cuBLAS", ["-xf", archive("cublas.zip"), "-C", join(tmp, "bin"), "--strip-components=3", ...CUBLAS.map((dll) => `*/bin/x64/${dll}`)]);
  mkdirSync(join(tmp, "licenses", "cublas"), { recursive: true });
  await untar("la licence de cuBLAS", ["-xf", archive("cublas.zip"), "-C", join(tmp, "licenses", "cublas"), "--strip-components=1", "*/LICENSE"]);
  const missing = REQUIRED.filter((file) => !existsSync(join(tmp, file)));
  if (missing.length > 0) throw new Error(`Installation de Basalt : archive incomplète (${missing.join(", ")}).`);
  proceed();
  renameSync(tmp, dir);

  const uv = join(dir, "uv.exe");
  const env = uvEnv(dir);
  await run("l'installation de Python", uv, ["python", "install", BASALT_RUNTIME.python, "--no-registry", "--no-bin"], { cwd: dir, env, timeout: 900_000 });
  proceed();
  // --frozen: exactly uv.lock, every wheel checked against its SHA-256. All of them: Basalt's
  // own start check refuses to serve when a locked package is missing.
  await run(
    "l'installation des paquets Python",
    uv,
    ["sync", "--frozen", "--no-default-groups", "--no-build", "--python", BASALT_RUNTIME.python],
    { cwd: dir, env: { ...env, UV_PYTHON_DOWNLOADS: "never" }, timeout: 900_000 },
  );
  proceed();
  // Neither touches the graphics card.
  const version = (await run("la vérification du moteur", join(dir, "bin", "basalt.exe"), ["--version"], { cwd: dir, env, timeout: 60_000 })).trim();
  if (!version.startsWith(BASALT_RUNTIME.tag)) throw new Error(`Installation de Basalt : version inattendue (${version.slice(0, 80)}).`);
  await run("la vérification de Python", join(dir, ".venv", "Scripts", "python.exe"), ["-c", "import jinja2, numpy, PIL, psutil, regex"], { cwd: dir, env, timeout: 120_000 });
  rmSync(join(dir, ".uv"), { recursive: true, force: true });
  rmSync(uv, { force: true });
  proceed();
  writeFileSync(join(dir, READY), JSON.stringify({ version, python: BASALT_RUNTIME.python }, null, 2));
  rmSync(staging, { recursive: true, force: true });
  // Earlier Basalt versions, by their exact names. Nothing else in the folder is ours to delete.
  for (const entry of readdirSync(paths.runtime)) {
    if (!/^basalt-v\d+\.\d+\.\d+(\.tmp)?$/.test(entry) || entry === BASALT_RUNTIME.dirName) continue;
    try {
      rmSync(join(paths.runtime, entry), { recursive: true, force: true });
    } catch {
      // Only disk space.
    }
  }
}

let installing: Promise<void> | null = null;

/** Install Basalt, or finish an install that was cut short: archives already there are checked, not fetched again. */
export function installBasaltRuntime(): Promise<void> {
  installing ??= install().finally(() => (installing = null));
  return installing;
}

async function install(): Promise<void> {
  if (basaltExe()) return;
  if (!IS_WINDOWS || process.arch !== "x64") throw new Error("Le moteur Basalt n'est proposé que sous Windows x64.");
  abort = new AbortController();
  const staging = join(paths.runtime, STAGING);
  mkdirSync(staging, { recursive: true });
  const files = BASALT_RUNTIME.archives.map((a) => ({ url: a.url, dest: join(staging, a.name), size: a.size, sha256: a.sha256 }));
  // startJob skips files that exist: check them first.
  for (const file of files) {
    if (existsSync(file.dest) && (await sha256File(file.dest).catch(() => "")) !== file.sha256) rmSync(file.dest, { force: true });
  }
  const missing = files.filter((f) => !existsSync(f.dest)).reduce((sum, f) => sum + f.size, 0);
  const problem = basaltDiskProblem(diskFree(paths.runtime), missing);
  await startJob(BASALT_JOB, "Moteur Basalt (RTX 50)", problem ? [] : files, async () => {
    if (problem) throw new Error(problem);
    await unpack(staging);
  });
  if (abort.signal.aborted || !basaltExe()) throw new Error(basaltRuntimeDownload()?.error ?? "L'installation du moteur Basalt a échoué.");
}
