import { execCommand } from "@getpaseo/plugin/server";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { basename, join } from "node:path";
import type { GpuInfo, GpuVendor } from "../shared/rpc";
import { EXE, IS_MAC, IS_WINDOWS, paths } from "./paths";

/**
 * The card the engine runs on: NVIDIA first (CUDA engine, measured with nvidia-smi),
 * else the AMD, Intel or other card with the most VRAM (Vulkan engine). On a Mac, the
 * Apple chip's GPU (Metal engine).
 */
export async function detectGpu(): Promise<GpuInfo | null> {
  if (IS_MAC) return detectAppleGpu();
  return (await detectNvidiaGpu()) ?? (IS_WINDOWS ? await detectOtherGpu() : detectLinuxGpu());
}

/**
 * Multi-GPU machines: keep the card with the most VRAM. The engine is pinned to it
 * (engine.ts): left to itself llama.cpp splits the model across every card, which
 * --fit and the VRAM measures here don't account for (RTX 5080 + 3080: crash on the
 * first request, then a restart loop).
 */
function biggest(gpus: Omit<GpuInfo, "cards">[]): GpuInfo | null {
  gpus.sort((a, b) => b.vramTotalMiB - a.vramTotalMiB || a.index - b.index);
  const best = gpus[0];
  return best ? { ...best, cards: gpus.length } : null;
}

export async function detectNvidiaGpu(): Promise<GpuInfo | null> {
  try {
    const { stdout } = await execCommand(
      "nvidia-smi",
      ["--query-gpu=index,name,memory.total,memory.used,memory.free,compute_cap,driver_version", "--format=csv,noheader,nounits"],
      { timeout: 10_000 },
    );
    const gpus = stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.split(",").map((s) => s.trim()))
      .filter((f) => f.length >= 6)
      .map(([index, name, total, used, free, cap, driver]) => {
        const majorMatch = (driver ?? "").match(/^(\d+)/);
        return {
          vendor: "nvidia" as const,
          index: Number(index),
          name,
          vramTotalMiB: Number(total),
          vramUsedMiB: Number(used),
          vramFreeMiB: Number(free),
          computeCap: Number(cap),
          driverMajor: majorMatch ? Number(majorMatch[1]) : undefined,
          driverVersion: driver || undefined,
          deviceId: 0,
        };
      });
    return biggest(gpus);
  } catch {
    return null;
  }
}

/** Is this driver `wanted` or later? Every number counts: 580.40 is older than 580.65. Unknown: no. */
export function driverAtLeast(version: string | undefined, wanted: string): boolean {
  if (!version || !/^\d+(\.\d+)*$/.test(version)) return false;
  const have = version.split(".").map(Number);
  for (const [i, need] of wanted.split(".").map(Number).entries()) {
    if ((have[i] ?? 0) !== need) return (have[i] ?? 0) > need;
  }
  return true;
}

const VENDORS: Record<number, GpuVendor> = { 0x10de: "nvidia", 0x1002: "amd", 0x1022: "amd", 0x8086: "intel" };

/**
 * Any vendor, without its tools. DirectX keeps one registry key per adapter it has seen
 * (name, vendor, dedicated VRAM, LUID), and Windows' GPU counters give the dedicated memory
 * all programs use, per LUID. Only adapters present now have a counter; a LUID can come
 * back after a reboot, so the key seen last wins. Microsoft's software renderer is skipped.
 */
const OTHER_GPUS_PS = `
$used = @{}
Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | ForEach-Object {
  if ($_.Name -match '^luid_0x([0-9a-f]{8})_0x([0-9a-f]{8})_phys_0$') { $used[[Convert]::ToInt64($matches[1] + $matches[2], 16)] = $_.DedicatedUsage }
}
Get-ChildItem HKLM:\\SOFTWARE\\Microsoft\\DirectX | ForEach-Object { Get-ItemProperty $_.PSPath } |
  Where-Object { $_.Description -and $_.VendorId -ne 0x1414 -and $used.ContainsKey([int64]$_.AdapterLuid) } |
  Sort-Object LastSeen -Descending | Group-Object AdapterLuid | ForEach-Object { $_.Group[0] } |
  ForEach-Object { "{0}|{1}|{2}|{3}|{4}" -f $_.VendorId, $_.DedicatedVideoMemory, $used[[int64]$_.AdapterLuid], [int]$_.DeviceId, $_.Description }
`;

export async function detectOtherGpu(): Promise<GpuInfo | null> {
  try {
    const { stdout } = await execCommand("powershell.exe", ["-NoProfile", "-Command", OTHER_GPUS_PS], { timeout: 20_000 });
    const MIB = 1024 * 1024;
    const gpus = stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim().split("|"))
      .filter((f) => f.length >= 5 && Number(f[1]) > 0)
      .map(([vendorId, total, used, deviceId, ...name]) => {
        const totalMiB = Math.round(Number(total) / MIB);
        const usedMiB = Math.min(totalMiB, Math.round(Number(used) / MIB));
        return {
          vendor: VENDORS[Number(vendorId)] ?? ("other" as const),
          index: -1,
          name: name.join("|"),
          vramTotalMiB: totalMiB,
          vramUsedMiB: usedMiB,
          vramFreeMiB: totalMiB - usedMiB,
          computeCap: 0,
          deviceId: Number(deviceId) || 0,
        };
      });
    return biggest(gpus);
  } catch {
    return null;
  }
}

/**
 * Linux, AMD (and any driver that publishes its VRAM like amdgpu does): sysfs gives the
 * vendor and the VRAM every program uses. Cards whose driver doesn't (Intel) are skipped.
 */
export function detectLinuxGpu(): GpuInfo | null {
  const MIB = 1024 * 1024;
  const read = (file: string) => {
    try {
      return readFileSync(file, "utf8").trim();
    } catch {
      return "";
    }
  };
  let cards: string[];
  try {
    cards = readdirSync("/sys/class/drm").filter((entry) => /^card\d+$/.test(entry));
  } catch {
    return null;
  }
  const gpus = cards.flatMap((card) => {
    const device = join("/sys/class/drm", card, "device");
    const total = Number(read(join(device, "mem_info_vram_total")));
    if (!total) return [];
    const used = Number(read(join(device, "mem_info_vram_used"))) || 0;
    const vendorId = Number(read(join(device, "vendor")));
    const deviceId = Number(read(join(device, "device"))) || 0;
    const vendor = VENDORS[vendorId] ?? ("other" as const);
    const totalMiB = Math.round(total / MIB);
    const usedMiB = Math.min(totalMiB, Math.round(used / MIB));
    const label = vendor === "amd" ? "AMD Radeon" : vendor === "intel" ? "Intel Arc" : "Carte graphique";
    return [{
      vendor,
      index: -1,
      name: pciName(vendorId, deviceId) ?? `${label} (${basename(card)})`,
      vramTotalMiB: totalMiB,
      vramUsedMiB: usedMiB,
      vramFreeMiB: totalMiB - usedMiB,
      computeCap: 0,
      deviceId,
    }];
  });
  return biggest(gpus);
}

const VENDOR_NAMES: Record<number, string> = { 0x1002: "AMD", 0x8086: "Intel" };

/**
 * The card's marketing name from the PCI database every distribution ships (hwdata or
 * pciutils): 1002:7550 -> "AMD Radeon RX 9070/9070 XT/9070 GRE". sysfs only gives the ids.
 */
function pciName(vendorId: number, deviceId: number): string | null {
  const hex = (id: number) => id.toString(16).padStart(4, "0");
  for (const file of ["/usr/share/hwdata/pci.ids", "/usr/share/misc/pci.ids", "/usr/share/pci.ids"]) {
    let text: string;
    try {
      text = readFileSync(file, "latin1");
    } catch {
      continue;
    }
    const start = text.indexOf(`\n${hex(vendorId)}  `);
    if (start < 0) return null;
    for (const line of text.slice(start + 1).split("\n").slice(1)) {
      if (/^[0-9a-f]{4} /.test(line)) break; // next vendor
      const match = new RegExp(`^\\t${hex(deviceId)}  (.+)$`).exec(line);
      if (!match) continue;
      // "Navi 48 [Radeon RX 9070/9070 XT/9070 GRE]": the part in brackets is what buyers know.
      const name = /\[(.+)\]/.exec(match[1])?.[1] ?? match[1];
      const brand = VENDOR_NAMES[vendorId];
      return brand && !name.startsWith(brand) ? `${brand} ${name}` : name;
    }
    return null;
  }
  return null;
}

/** The card llama.cpp lists, with its VRAM in MiB. */
interface ListedDevice {
  device: string;
  name: string;
  mib: number;
}

/**
 * Which of the engine's devices is this card. By name first (Windows: DirectX and the
 * engine agree). Linux names a card from the PCI database and the engine from its driver
 * ("AMD Radeon RX 9070/9070 XT/9070 GRE" against "AMD Radeon RX 9070 XT (RADV GFX1201)"):
 * then by VRAM size, which both read from the same driver, when a single device has it.
 */
function findCard(found: ListedDevice[], gpu: Pick<GpuInfo, "name" | "vramTotalMiB">, sameName: (a: string, b: string) => boolean): ListedDevice | undefined {
  const named = found.find((card) => sameName(card.name, gpu.name));
  if (named) return named;
  const sized = found.filter((card) => Math.abs(card.mib - gpu.vramTotalMiB) <= 64);
  return sized.length === 1 ? sized[0] : undefined;
}

/**
 * Apple Silicon: the GPU shares the RAM. macOS lets it wire about 2/3 of it (3/4 above
 * 36 GB), or what `iogpu.wired_limit_mb` sets; what other apps hold counts as used.
 */
export async function detectAppleGpu(): Promise<GpuInfo | null> {
  if (process.arch !== "arm64") return null;
  const sysctl = async (key: string) => {
    try {
      return (await execCommand("sysctl", ["-n", key], { timeout: 5_000 })).stdout.trim();
    } catch {
      return "";
    }
  };
  const ramMiB = Math.round(totalmem() / (1024 * 1024));
  const wired = Number(await sysctl("iogpu.wired_limit_mb"));
  const limitMiB = wired > 0 ? wired : Math.round(ramMiB * (ramMiB > 36 * 1024 ? 0.75 : 2 / 3));
  // Memory the system could hand over now: free, inactive, speculative and purgeable pages.
  let availableMiB = limitMiB;
  try {
    const { stdout } = await execCommand("vm_stat", [], { timeout: 5_000 });
    const page = Number(/page size of (\d+)/.exec(stdout)?.[1] ?? 16384);
    const pages = (label: string) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(stdout)?.[1] ?? 0);
    const free = pages("Pages free") + pages("Pages inactive") + pages("Pages speculative") + pages("Pages purgeable");
    availableMiB = Math.round((free * page) / (1024 * 1024));
  } catch {
    // Keep the whole limit.
  }
  const freeMiB = Math.max(0, Math.min(limitMiB, availableMiB));
  return {
    vendor: "apple",
    index: -1,
    cards: 1,
    name: (await sysctl("machdep.cpu.brand_string")) || "Apple Silicon",
    vramTotalMiB: limitMiB,
    vramUsedMiB: limitMiB - freeMiB,
    vramFreeMiB: freeMiB,
    computeCap: 0,
    deviceId: 0,
  };
}

/** Lines like "Vulkan0: AMD Radeon RX 9070 XT (RADV GFX1201) (16304 MiB, 16140 MiB free)". */
function listedDevices(output: string, prefix: "Vulkan" | "ROCm"): ListedDevice[] {
  const found: ListedDevice[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = new RegExp(`^\\s*(${prefix}\\d+):\\s*(.+?)\\s*\\((\\d+) MiB`).exec(line);
    if (match) found.push({ device: match[1], name: match[2], mib: Number(match[3]) });
  }
  return found;
}

/**
 * llama.cpp's name for a card in its Vulkan engine ("Vulkan1"), to pin it with --device.
 * Vulkan and DirectX name cards the same way, give or take (R)/(TM) marks; on Linux the
 * card is found by its VRAM size (findCard).
 */
export async function vulkanCard(exe: string, gpu: Pick<GpuInfo, "name" | "vramTotalMiB">): Promise<{ visible: string | null; device: string | null }> {
  const norm = (s: string) => s.toLowerCase().replace(/\((r|tm)\)/g, "").replace(/\s+/g, " ").trim();
  const sameName = (a: string, b: string) => norm(a) === norm(b);
  const list = async (env?: NodeJS.ProcessEnv) => {
    const { stdout, stderr } = await execCommand(exe, ["--list-devices"], { timeout: 30_000, env });
    return listedDevices(`${stdout}\n${stderr}`, "Vulkan");
  };
  try {
    const all = await list();
    const card = findCard(all, gpu, sameName);
    // Unpinned: llama.cpp then uses every dedicated card.
    if (!card) return { visible: null, device: null };
    if (all.length === 1) return { visible: null, device: card.device };
    // The index counts every Vulkan device of the PC, in the driver's order: try each.
    for (let index = 0; index < 8; index++) {
      try {
        const only = await list({ ...process.env, GGML_VK_VISIBLE_DEVICES: String(index) });
        if (only.length === 1 && only[0].name === card.name && only[0].mib === card.mib) return { visible: String(index), device: card.device };
      } catch {
        // Past the last device.
      }
    }
    return { visible: null, device: card.device };
  } catch {
    return { visible: null, device: null };
  }
}

export interface RocmCard {
  /** --device name once the card is alone. */
  device: string;
  /** HIP_VISIBLE_DEVICES index that hides every other AMD chip, or null when the card is alone anyway. */
  visible: string | null;
}

const rocmCards = new Map<string, RocmCard | null>();

/**
 * How the ROCm engine reaches this card, or null when it can't: it does not see it (the
 * engine would then run on the CPU without a word), or it sees several chips and the card
 * can't be isolated. With an integrated AMD chip next to the card, --device alone is not
 * enough (llama.cpp #23152): the chip is hidden with HIP_VISIBLE_DEVICES, whose index is
 * found by trying. Asked once per engine: the answer only changes with the driver.
 */
export async function rocmCard(exe: string, gpu: Pick<GpuInfo, "name" | "vramTotalMiB">): Promise<RocmCard | null> {
  if (existsSync(paths.rocmTest)) return { device: "none", visible: null };
  const key = `${exe}|${gpu.name}`;
  const known = rocmCards.get(key);
  if (known !== undefined) return known;
  const norm = (s: string) => s.toLowerCase().replace(/\((r|tm)\)/g, "").replace(/\s+/g, " ").trim();
  const sameName = (a: string, b: string) => norm(a) === norm(b) || norm(a).includes(norm(b)) || norm(b).includes(norm(a));
  const list = async (env?: NodeJS.ProcessEnv) => {
    const { stdout, stderr } = await execCommand(exe, ["--list-devices"], { timeout: 60_000, env });
    return listedDevices(`${stdout}\n${stderr}`, "ROCm");
  };
  let card: RocmCard | null = null;
  try {
    const all = await list();
    const mine = findCard(all, gpu, sameName);
    if (mine && all.length === 1) {
      card = { device: mine.device, visible: null };
    } else if (mine) {
      for (let index = 0; index < 8 && !card; index++) {
        try {
          const only = await list({ ...process.env, HIP_VISIBLE_DEVICES: String(index) });
          if (only.length === 1 && only[0].name === mine.name && only[0].mib === mine.mib) card = { device: only[0].device, visible: String(index) };
        } catch {
          // Past the last device.
        }
      }
    }
  } catch {
    // Missing library, old driver: not usable.
  }
  rocmCards.set(key, card);
  return card;
}

export interface ProcessGpuMemory {
  dedicatedMiB: number;
  sharedMiB: number;
  /**
   * Linux amdgpu only: what the engine asked to have in VRAM that the driver keeps elsewhere
   * ("amd-evicted-vram"), the real spill. GTT alone also counts host buffers the engine pins
   * on purpose (MoE experts left on the CPU with --load-mode none: 1.5-2.3 GB on an RX 9070 XT).
   */
  evictedMiB?: number;
}

/**
 * Where the driver really put what this process allocated on the cards. An AMD driver
 * accepts an allocation it then keeps in system memory ("shared"), where the card reads it
 * many times slower, and the engine never learns about it (llama.cpp #30888).
 * Windows: the GPU performance counters. Linux: the DRM fdinfo of the process (amdgpu).
 */
export async function processGpuMemory(pid: number): Promise<ProcessGpuMemory | null> {
  if (!IS_WINDOWS) return IS_MAC ? null : linuxGpuMemory(pid);
  const script =
    `$r = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory | Where-Object { $_.Name -like 'pid_${pid}_*' }; ` +
    "if ($r) { '{0} {1}' -f (($r | Measure-Object DedicatedUsage -Sum).Sum), (($r | Measure-Object SharedUsage -Sum).Sum) }";
  try {
    const { stdout } = await execCommand("powershell.exe", ["-NoProfile", "-Command", script], { timeout: 20_000 });
    const match = /^(\d+) (\d+)\s*$/m.exec(stdout);
    if (!match) return null;
    return { dedicatedMiB: Math.round(Number(match[1]) / 1048576), sharedMiB: Math.round(Number(match[2]) / 1048576) };
  } catch {
    return null;
  }
}

/**
 * Linux: each DRM client the process opened reports its memory in /proc/<pid>/fdinfo
 * ("drm-memory-vram: 15250348 KiB", "drm-memory-gtt: 129808 KiB"). GTT is system memory the
 * card reaches over PCIe: the "shared" memory of Windows. One client can be open through
 * several descriptors: counted once. Null when the driver publishes nothing (old kernel).
 */
function linuxGpuMemory(pid: number): ProcessGpuMemory | null {
  const dir = `/proc/${pid}/fdinfo`;
  let fds: string[];
  try {
    fds = readdirSync(dir);
  } catch {
    return null;
  }
  const clients = new Map<string, { vram: number; gtt: number; evicted: number | null }>();
  for (const fd of fds) {
    let text: string;
    try {
      text = readFileSync(join(dir, fd), "utf8");
    } catch {
      continue;
    }
    if (!text.includes("drm-driver:")) continue;
    const kib = (key: string) => Number(new RegExp(`^${key}:\\s*(\\d+)\\s*KiB`, "m").exec(text)?.[1] ?? 0);
    const id = `${/^drm-pdev:\s*(\S+)/m.exec(text)?.[1] ?? ""}|${/^drm-client-id:\s*(\d+)/m.exec(text)?.[1] ?? fd}`;
    // Older kernels lack the amd-* keys: evictedMiB is then left out.
    const evicted = /^amd-evicted-vram:/m.test(text) ? kib("amd-evicted-vram") : null;
    clients.set(id, { vram: kib("drm-memory-vram"), gtt: kib("drm-memory-gtt"), evicted });
  }
  if (clients.size === 0) return null;
  let vram = 0;
  let gtt = 0;
  let evicted: number | null = 0;
  for (const client of clients.values()) {
    vram += client.vram;
    gtt += client.gtt;
    evicted = evicted === null || client.evicted === null ? null : evicted + client.evicted;
  }
  const memory: ProcessGpuMemory = { dedicatedMiB: Math.round(vram / 1024), sharedMiB: Math.round(gtt / 1024) };
  if (evicted !== null) memory.evictedMiB = Math.round(evicted / 1024);
  return memory;
}

/**
 * Windows commit charge. Whatever the engine puts in VRAM is also reserved here
 * (measured: +16 GB of commit for 13 GB of VRAM, 1 GB of real RAM). The limit is
 * RAM + paging file: a small paging file makes the engine crash on load.
 */
export async function virtualMemory(): Promise<{ limitMiB: number; usedMiB: number } | null> {
  // Linux and macOS don't reserve system memory for what goes to VRAM.
  if (!IS_WINDOWS) return null;
  try {
    const { stdout } = await execCommand(
      "powershell.exe",
      ["-NoProfile", "-Command", "$o = Get-CimInstance Win32_OperatingSystem; \"$($o.TotalVirtualMemorySize) $($o.FreeVirtualMemory)\""],
      { timeout: 20_000 },
    );
    const [total, free] = stdout.trim().split(/\s+/).map(Number);
    if (!total || !Number.isFinite(free)) return null;
    return { limitMiB: Math.floor(total / 1024), usedMiB: Math.floor((total - free) / 1024) };
  } catch {
    return null;
  }
}

/**
 * Detect an active live-streaming encoder (OBS Studio, Streamlabs) so auto VRAM sizing
 * keeps extra headroom and runs the inference process at below-normal priority.
 */
export async function detectStreamingApp(): Promise<string | null> {
  const app = await readStreamingApp();
  // A failed read (PC too busy to answer in time) must not pass for "OBS is closed".
  if (app !== undefined) streamingApp = app;
  streamingReadAt = Date.now();
  return streamingApp;
}

const STREAMING_CACHE_MS = 10_000;
let streamingApp: string | null = null;
let streamingReadAt = 0;
let streamingRead: Promise<unknown> | null = null;

/** Last known answer, for the status polls: never waits, re-read in the background after 10 s. */
export function lastStreamingApp(): string | null {
  if (!streamingRead && Date.now() - streamingReadAt > STREAMING_CACHE_MS) {
    streamingRead = detectStreamingApp().finally(() => (streamingRead = null));
  }
  return streamingApp;
}

/** Undefined when the process list could not be read. */
async function readStreamingApp(): Promise<string | null | undefined> {
  try {
    if (IS_WINDOWS) {
      const { stdout } = await execCommand("tasklist.exe", ["/FO", "CSV", "/NH"], { timeout: 5_000 });
      if (/"obs(64|32)?\.exe"/i.test(stdout)) return "OBS";
      if (/"Streamlabs Desktop\.exe"/i.test(stdout)) return "Streamlabs";
      return null;
    }
    const { stdout } = await execCommand("pgrep", ["-i", "^obs$"], { timeout: 3_000 });
    return stdout.trim() ? "OBS" : null;
  } catch (error) {
    // pgrep exits with 1 when nothing matches.
    return !IS_WINDOWS && (error as { code?: unknown }).code === 1 ? null : undefined;
  }
}

/** Processes listening on a local TCP port. Empty when none, or when the system can't tell. */
export async function portOwners(port: number): Promise<number[]> {
  if (IS_WINDOWS) {
    const owners = await netstatOwners(port).catch(() => []);
    if (owners.length > 0) return owners;
  }
  try {
    if (IS_WINDOWS) {
      const { stdout } = await execCommand(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction Stop).OwningProcess`],
        { timeout: 10_000 },
      );
      return stdout.split(/\s+/).filter(Boolean).map(Number);
    }
    const { stdout } = await execCommand("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { timeout: 5_000 });
    return stdout.split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

async function netstatOwners(port: number): Promise<number[]> {
  // The state's name depends on Windows' language: a listener is the one whose remote port is 0.
  const { stdout } = await execCommand("netstat.exe", ["-ano", "-p", "TCP"], { timeout: 5_000 });
  return [...stdout.matchAll(/^\s*TCP\s+\S+:(\d+)\s+\S+:0\s.*?(\d+)\s*$/gm)].filter((m) => Number(m[1]) === port).map((m) => Number(m[2]));
}

async function which(command: string): Promise<string | null> {
  try {
    const { stdout } = await execCommand(IS_WINDOWS ? "where.exe" : "which", [command], { timeout: 5_000 });
    return stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? null;
  } catch {
    return null;
  }
}

/**
 * Real Bun binary: $BUN_INSTALL/bin, ~/.bun/bin, or any bun.exe/bun on PATH (winget,
 * scoop, Homebrew, package manager). On Windows we ask for `bun.exe` specifically so an
 * npm shim (bun.cmd / bun.ps1) is skipped.
 */
async function findBun(): Promise<string | null> {
  const candidates = [
    process.env.BUN_INSTALL ? join(process.env.BUN_INSTALL, "bin", `bun${EXE}`) : null,
    join(homedir(), ".bun", "bin", `bun${EXE}`),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  const onPath = await which(`bun${EXE}`);
  if (onPath && existsSync(onPath) && (!IS_WINDOWS || /\.exe$/i.test(onPath))) return onPath;
  return null;
}

/**
 * Command that starts Oh My Pi. The installer puts it in its own folder and it runs through
 * bun directly: Bun's global install could land in a user's stray ~/node_modules, and
 * the omp.exe launcher needs bun.exe on the PATH of whatever starts it.
 */
export async function findOmp(): Promise<string[] | null> {
  const cli = join(paths.base, "agent", "node_modules", "@oh-my-pi", "pi-coding-agent", "dist", "cli.js");
  const bun = await findBun();
  if (existsSync(cli) && bun) return [bun, cli];
  const bunGlobals = [
    process.env.BUN_INSTALL ? join(process.env.BUN_INSTALL, "bin", `omp${EXE}`) : null,
    join(homedir(), ".bun", "bin", `omp${EXE}`),
  ];
  for (const candidate of bunGlobals) {
    if (candidate && existsSync(candidate)) return [candidate];
  }
  const found = await which("omp");
  return found ? [found] : null;
}

export async function ompVersion(command: string[]): Promise<string | null> {
  try {
    const { stdout } = await execCommand(command[0], [...command.slice(1), "--version"], { timeout: 15_000 });
    return stdout.trim().replace(/^omp\//, "") || null;
  } catch {
    return null;
  }
}

export async function hasNpx(): Promise<boolean> {
  return (await which("npx")) !== null;
}
