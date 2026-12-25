// Installing Basalt from a local server: real downloads, real tar.exe, a pretend uv.
import { alive, fakeExe, HOME, log, order, until, WINDOWS } from "./helpers";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import * as catalog from "../server/basalt-catalog";
import * as download from "../server/download";

const on = test.skipIf(!WINDOWS);
const runtime = join(HOME, "runtime");
const work = join(HOME, "archives");
const hits: string[] = [];
/** What the server does to one file: damage it, or cut the connection half-way, once. */
const trouble = { damage: "", cut: "" };
let free: number | null = null;
let port = 0;

const server = createServer((req, res) => {
  const name = req.url!.slice(1);
  hits.push(req.headers.range ? `${name} ${req.headers.range}` : name);
  let body = readFileSync(join(work, name));
  if (trouble.damage === name) {
    body = Buffer.from(body);
    body[body.length - 1] ^= 1;
  }
  const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
  res.writeHead(from ? 206 : 200, { "content-length": body.length - from });
  if (trouble.cut !== name) return void res.end(body.subarray(from));
  trouble.cut = "";
  res.write(body.subarray(from, body.length >> 1), () => setTimeout(() => res.destroy(), 100));
});

let install: typeof import("../server/basalt-install");
let llama: typeof import("../server/runtime");
const dir = join(runtime, "basalt-v0.11.0");

beforeAll(async () => {
  if (!WINDOWS) return;
  const tar = join(process.env.SystemRoot!, "System32", "tar.exe");
  const zip = (name: string, files: Record<string, string | null>) => {
    const root = join(work, `${name}.d`);
    for (const [path, content] of Object.entries(files)) {
      const target = join(root, path);
      mkdirSync(join(target, ".."), { recursive: true });
      if (content !== null) writeFileSync(target, content);
      else {
        try {
          linkSync(fake, target);
        } catch {
          copyFileSync(fake, target);
        }
      }
    }
    // Stored, not compressed: quicker.
    execFileSync(tar, ["-a", "-cf", join(work, name), "--options", "zip:compression=store", "-C", root, ...readdirSync(root)]);
    const body = readFileSync(join(work, name));
    return { name, url: `http://127.0.0.1:${port}/${name}`, size: statSync(join(work, name)).size, sha256: createHash("sha256").update(body).digest("hex") };
  };
  const fake = await fakeExe();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
  // As in the real archives: one top folder, except for uv.
  const archives = [
    zip("basalt.zip", { "basalt/bin/basalt.exe": null, "basalt/serve/server.py": "x", "basalt/uv.lock": "x", "basalt/LICENSE": "x" }),
    zip("uv.zip", { "uv.exe": null }),
    zip("cublas.zip", { "lib/bin/x64/cublas64_13.dll": "x", "lib/bin/x64/cublasLt64_13.dll": "x", "lib/bin/x64/nvblas64_13.dll": "x", "lib/LICENSE": "x" }),
  ];
  zip("llama.zip", { "llama-server.exe": "x" });
  mock.module("../server/basalt-catalog", () => ({ ...catalog, BASALT_RUNTIME: { ...catalog.BASALT_RUNTIME, archives } }));
  mock.module("../server/download", () => ({ ...download, diskFree: () => free }));
  install = await import("../server/basalt-install");
  llama = await import("../server/runtime");
  order({});
}, 60_000);

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

on("disque trop plein : refusé avant tout téléchargement", async () => {
  free = 800e6;
  await expect(install.installBasaltRuntime()).rejects.toThrow(/Pas assez de place/);
  expect(hits).toEqual([]);
  free = null;
});

on("somme fausse : fichier jeté, rien d'installé", async () => {
  trouble.damage = "basalt.zip";
  await expect(install.installBasaltRuntime()).rejects.toThrow(/empreinte SHA-256 différente/);
  trouble.damage = "";
  expect(readdirSync(join(runtime, "_download_basalt"))).toEqual([]);
  expect(existsSync(dir)).toBe(false);
  expect(install.basaltExe()).toBeNull();
}, 20_000);

on("connexion coupée puis uv en échec : reprise au bon endroit, moteur jamais vu comme installé", async () => {
  hits.length = 0;
  trouble.cut = "basalt.zip";
  order({ uvFails: "sync" });
  await expect(install.installBasaltRuntime()).rejects.toThrow(/paquets Python a échoué.*connection reset/);
  expect(hits.length).toBe(4);
  expect(hits[1]).toMatch(/^basalt\.zip bytes=\d{5,}-$/);
  expect(existsSync(dir)).toBe(true);
  expect(install.basaltExe()).toBeNull();
}, 30_000);

on("annulation pendant uv : uv s'arrête, la suite peut reprendre", async () => {
  order({ uvHangs: "python" });
  const run = install.installBasaltRuntime().catch((e: Error) => e.message);
  await until(() => log("uv").length === 1);
  install.cancelBasaltInstall();
  expect(await run).toBe("Annulé");
  await until(() => !alive(log("uv")[0].pid));
  expect(install.basaltExe()).toBeNull();
}, 20_000);

on("nouvel essai : seule l'archive abîmée revient, puis le ménage ne touche qu'à Basalt", async () => {
  hits.length = 0;
  truncateSync(join(runtime, "_download_basalt", "uv.zip"), 1000);
  for (const other of ["basalt-v0.10.0", "basalt-v0.10.0.tmp", "basalt-sauvegarde", "basalt-v0.10.0-copie", "b1-cuda-13.5", "ortaria-win-v2"]) mkdirSync(join(runtime, other), { recursive: true });
  order({});
  await install.installBasaltRuntime();
  expect(hits).toEqual(["uv.zip"]);
  expect(install.basaltExe()).toBe(join(dir, "bin", "basalt.exe"));
  expect(JSON.parse(readFileSync(join(dir, "capet-ready.json"), "utf8")).version).toBe("v0.11.0 (fake)");
  expect(readdirSync(runtime).sort()).toEqual(["b1-cuda-13.5", "basalt-sauvegarde", "basalt-v0.10.0-copie", "basalt-v0.11.0", "ortaria-win-v2"]);
  for (const gone of [".uv", "uv.exe"]) expect(existsSync(join(dir, gone)), gone).toBe(false);
  expect(existsSync(join(dir, "bin", "nvblas64_13.dll"))).toBe(false);
  const [python, sync] = log("uv");
  expect(python.args).toEqual(["python", "install", catalog.BASALT_RUNTIME.python, "--no-registry", "--no-bin"]);
  expect(sync.args!.join(" ")).toMatch(/^sync --frozen --no-default-groups --no-build/);
  for (const [name, value] of Object.entries(sync.env!)) {
    if (/_DIR$|_ENVIRONMENT$/.test(name)) expect(value.startsWith(dir), name).toBe(true);
  }
}, 30_000);

on("version inattendue dans l'archive : refusée", async () => {
  writeFileSync(join(dir, "uv.lock"), "");
  const { rmSync } = await import("node:fs");
  rmSync(join(dir, "capet-ready.json"));
  order({ version: "v9.9.9" });
  await expect(install.installBasaltRuntime()).rejects.toThrow(/version inattendue \(v9\.9\.9\)/);
  expect(install.basaltExe()).toBeNull();
  order({});
  await install.installBasaltRuntime();
}, 40_000);

on("installer llama.cpp ensuite laisse Basalt en place", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) =>
    String(url).includes("api.github.com") ? new Response("{}") : real(`http://127.0.0.1:${port}/llama.zip`)) as typeof fetch;
  try {
    await llama.installRuntime("vulkan");
  } finally {
    globalThis.fetch = real;
  }
  expect(!!llama.findServerExe("vulkan")).toBe(true);
  expect(existsSync(join(runtime, "b1-cuda-13.5"))).toBe(false);
  expect(!!install.basaltExe()).toBe(true);
}, 20_000);

on("hors ligne : une fois installé, rien n'est demandé au réseau", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new Error("hors ligne"))) as unknown as typeof fetch;
  try {
    await install.installBasaltRuntime();
    expect(llama.findServerExe("cuda-13.5", undefined, "basalt")).toBe(join(dir, "bin", "basalt.exe"));
  } finally {
    globalThis.fetch = real;
  }
});
