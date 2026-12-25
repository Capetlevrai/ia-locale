// The real Basalt, installed, with its own mock engine: no graphics card, driver or model is
// touched. Skipped unless CAPET_BASALT_REAL names a data folder where Basalt is installed.
//   CAPET_BASALT_REAL=<folder> bun test tests/basalt-real.test.ts
import { alive, freePort, HOME, until } from "./helpers";
import { beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as basalt from "../server/basalt";
import { findModel } from "../server/catalog";

const real = process.env.CAPET_BASALT_REAL;
const on = test.skipIf(!real || process.platform !== "win32");
const model = findModel("muse-glimmer-1.5-30b-basalt-16")!;
const key = "cle-d-essai-0123456789";
const keyFile = join(HOME, "k.txt");

beforeAll(() => {
  if (!real) return;
  // Reached through a folder with accents, spaces and an ampersand.
  symlinkSync(join(real, "runtime", "basalt-v0.11.0"), join(HOME, "runtime", "basalt-v0.11.0"), "junction");
  mkdirSync(basalt.basaltHome(), { recursive: true });
  writeFileSync(keyFile, `${key}\n`);
});

async function start() {
  const port = await freePort();
  const args = basalt.basaltArgs({ model, vision: true }, { modelFile: "x", keyFile, port, gpuIndex: 0, ctx: 32768, reserveMiB: 1024, dflash: true });
  // The mock engine takes none of the real one's options.
  for (const name of ["--model", "--gpu", "--kv", "--max-context", "--spec", "--vision", "--vram-reserve-mib"]) args.splice(args.indexOf(name), 2);
  const proc = spawn(basalt.basaltExe()!, [...args, "--mock-engine"], { env: basalt.basaltEnv(), windowsHide: true });
  let output = "";
  for (const stream of [proc.stdout, proc.stderr]) stream.on("data", (chunk) => (output += chunk));
  const ctx = await basalt.waitBasaltReady(proc, { port, key, modelId: model.id, timeoutMs: 20_000 });
  const pids = (await basalt.basaltProcesses()).map(([pid]) => pid);
  return { proc, port, ctx, pids, output: () => output };
}

on("démarre, répond, ne note ni clé ni texte, s'arrête en entier", async () => {
  const { proc, port, ctx, pids, output } = await start();
  expect(ctx).toBeGreaterThan(0);
  expect(pids.length).toBe(3);
  basalt.trackBasalt(proc, null);
  const upstream = (path: string, body: object) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  const messages = [{ role: "user", content: "phrase-temoin-7431" }];
  const res = await upstream("/v1/chat/completions", {
    model: model.id, stream: true, messages, max_tokens: 60, timings_per_token: true, temperature: 0.7, top_p: 0.95, top_k: 20, min_p: 0,
    reasoning_effort: "high", reasoning_budget_tokens: 20, reasoning_budget_message: "x",
    tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }],
  });
  const text = await res.text();
  expect(res.status).toBe(200);
  // No `timings` from the mock engine: that part is only checked against our own fake.
  expect(text).toMatch(/"completion_tokens": ?60/);
  expect(text.trim().endsWith("data: [DONE]")).toBe(true);
  expect(output()).not.toContain(key);
  expect(output()).not.toContain("phrase-temoin");
  await basalt.stopBasalt(proc);
  expect(pids.filter(alive)).toEqual([]);
}, 40_000);

on("lanceur tué seul : le reste suit (job Windows)", async () => {
  const { proc, pids } = await start();
  process.kill(proc.pid!, "SIGKILL");
  await until(() => !pids.some(alive), 5000);
}, 40_000);

on("serveur Python tué seul : le lanceur suit", async () => {
  const { pids } = await start();
  const rows = await basalt.basaltProcesses();
  const server = rows.find(([pid]) => !rows.some(([, parent]) => parent === pid))![0];
  process.kill(server, "SIGKILL");
  await until(() => !pids.some(alive), 5000);
}, 40_000);

