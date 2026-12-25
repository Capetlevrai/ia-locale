// The whole plugin with the real Basalt on the real card, step by step. Skipped unless
// CAPET_BASALT_CARTE names a data folder of its own, never the one Paseo uses, holding:
// Basalt installed, the 3.00-bit pack, and Muse Glimmer 16 GB with llama.cpp for the end.
//   CAPET_BASALT_CARTE=<folder> bun test tests/basalt-carte.test.ts
// Other ports than Paseo's: an installed plugin may be running. Nothing goes on the network.
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { deflateSync, crc32 } from "node:zlib";

const home = process.env.CAPET_BASALT_CARTE;
const on = test.skipIf(!home);
/** Another pack, and what takes over from it, with CAPET_BASALT_PACK and CAPET_BASALT_RELAIS. */
const PACK = process.env.CAPET_BASALT_PACK ?? "muse-glimmer-1.5-30b-basalt-16";
const RELAY = process.env.CAPET_BASALT_RELAIS ?? "muse-glimmer-1.5-30b-16";
let gateway = "";
let basalt: typeof import("../server/basalt");
let hardware: typeof import("../server/hardware");
let close: () => unknown = () => {};
let freeAtStart = 0;
/** The context it loaded with: the VRAM free that day decides. */
let ctx = 0;

const free = async () => (await hardware.detectGpu())!.vramFreeMiB;
const say = (what: string, ...rest: unknown[]) => console.log(`  ${what} :`, ...rest);
const admin = async (method: string, path: string, body?: object) =>
  (await fetch(`${gateway}/capet/${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) })).json() as Promise<any>;
const call = (body: object, signal?: AbortSignal) =>
  fetch(`${gateway}/v1/chat/completions`, {
    method: "POST", signal, headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: PACK, stream: true, max_tokens: 2048, reasoning_effort: "low", ...body }),
  });
const user = (content: unknown) => ({ messages: [{ role: "user", content }] });

/** A streamed answer, put back together. */
function read(text: string) {
  const parts = text.split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
  const calls: { id: string; type: "function"; function: { name: string; arguments: string } }[] = [];
  let content = "";
  for (const { choices } of parts) {
    const delta = choices?.[0]?.delta;
    content += delta?.content ?? "";
    for (const t of delta?.tool_calls ?? []) {
      const mine = (calls[t.index ?? 0] ??= { id: t.id, type: "function", function: { name: "", arguments: "" } });
      mine.function.name += t.function?.name ?? "";
      mine.function.arguments += t.function?.arguments ?? "";
    }
  }
  const timings = parts.findLast((p) => p.timings)?.timings;
  return { content, calls, timings, usage: parts.findLast((p) => p.usage)?.usage, error: parts.find((p) => p.error)?.error, done: text.includes("data: [DONE]") };
}
const ask = async (body: object) => read(await (await call(body)).text());

/** A square of one colour, as a PNG. */
function square(r: number, g: number, b: number, side = 128): string {
  const chunk = (name: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(side, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: side }, () => [r, g, b]).flat())]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: side }, () => row)));
  return `data:image/png;base64,${Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]).toString("base64")}`;
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

beforeAll(async () => {
  if (!home) return;
  const usual = join(process.env.LOCALAPPDATA ?? "", "CapetLocal");
  const pointer = join(usual, "home.txt");
  const taken = [usual, existsSync(pointer) ? readFileSync(pointer, "utf8").replace(/^\uFEFF/, "").trim() : ""].filter((d) => d && existsSync(d)).map((d) => realpathSync.native(d).toLowerCase());
  const mine = realpathSync.native(home).toLowerCase();
  if (taken.some((d) => mine === d || mine.startsWith(`${d}\\`))) throw new Error("CAPET_BASALT_CARTE désigne le dossier du plugin installé : choisis-en un autre.");
  process.env.CAPET_LOCAL_HOME = home;
  const paths = await import("../server/paths");
  const ports = { ENGINE_PORT: await freePort(), GATEWAY_PORT: await freePort() };
  mock.module("../server/paths", () => ({ ...paths, ...ports }));
  mock.module("../server/update", () => ({ latestRelease: async () => null }));
  hardware = { ...(await import("../server/hardware")) };
  mock.module("../server/hardware", () => ({ ...hardware, findOmp: async () => null, hasNpx: async () => false }));
  basalt = await import("../server/basalt");
  const { LocalSettingsSchema } = await import("../shared/settings");
  const values = LocalSettingsSchema.parse({ modelId: PACK });
  const store = { read: async () => ({ status: "ready", values, revision: "1" }), subscribe: () => () => {} };
  close = (await import("../index.server")).default({ registerSettings: () => store, handle() {}, before() {}, on() {} } as never) as () => unknown;
  gateway = `http://127.0.0.1:${ports.GATEWAY_PORT}`;
  await new Promise((resolve) => setTimeout(resolve, 500));
  freeAtStart = await free();
  say("VRAM libre au départ", freeAtStart, "Mio");
}, 60_000);

afterAll(async () => {
  if (!gateway) return;
  await admin("POST", "stop");
  await close();
}, 120_000);

on("chargement 3,00 bits : DFlash gardé, 48K au moins", async () => {
  const start = Date.now();
  const state = await admin("POST", "apply", {});
  say("état", state.state, state.modelId, `contexte ${state.ctx}`, `DFlash ${state.speculative}`, `${((Date.now() - start) / 1000).toFixed(1)} s`, state.notice ?? "", state.error ?? "");
  say("VRAM libre", await free(), "Mio");
  ctx = state.ctx;
  expect(state).toMatchObject({ state: "ready", modelId: PACK, speculative: "dflash" });
  expect(ctx).toBeGreaterThanOrEqual(49152);
}, 300_000);

on("réponse", async () => {
  const { content, timings, done } = await ask(user("Écris une fonction TypeScript qui inverse une chaîne, puis explique-la en deux phrases."));
  say("vitesse", timings?.predicted_per_second?.toFixed(1), "tok/s");
  expect(done).toBe(true);
  expect(content).toMatch(/function|=>/);
}, 180_000);

on("outils : appel, résultat, réponse", async () => {
  const tools = [{ type: "function", function: { name: "meteo", description: "Température d'une ville", parameters: { type: "object", properties: { ville: { type: "string" } }, required: ["ville"] } } }];
  const question = { role: "user", content: "Quelle température fait-il à Lyon ? Sers-toi de l'outil." };
  const first = await ask({ messages: [question], tools });
  say("appel", JSON.stringify(first.calls));
  expect(first.calls[0].function.name).toBe("meteo");
  expect(JSON.parse(first.calls[0].function.arguments).ville).toMatch(/Lyon/i);
  const last = await ask({ messages: [question, { role: "assistant", content: "", tool_calls: first.calls }, { role: "tool", tool_call_id: first.calls[0].id, content: "37 degrés" }], tools });
  expect(last.content).toContain("37");
}, 180_000);

on("image", async () => {
  const { content } = await ask(user([{ type: "text", text: "Quelle est la couleur de ce carré ? Un seul mot." }, { type: "image_url", image_url: { url: square(220, 20, 20) } }]));
  say("réponse", content.trim());
  expect(content).toMatch(/rouge/i);
}, 180_000);

on("annulation en pleine réponse : le moteur s'arrête d'écrire et reste disponible", async () => {
  const { ENGINE_PORT } = await import("../server/paths");
  const slots = async () => (await fetch(`http://127.0.0.1:${ENGINE_PORT}/slots`, { headers: { authorization: `Bearer ${basalt.BASALT_KEY}` } })).json() as Promise<{ is_processing: boolean }[]>;
  const stop = new AbortController();
  const res = await call({ ...user("Raconte une très longue histoire."), max_tokens: 8000 }, stop.signal);
  const reader = res.body!.getReader();
  for (let i = 0; i < 20; i++) await reader.read();
  expect((await slots()).some((s) => s.is_processing)).toBe(true);
  stop.abort();
  await reader.read().catch(() => {});
  const asked = Date.now();
  while ((await slots()).some((s) => s.is_processing)) {
    if (Date.now() - asked > 10_000) throw new Error("le moteur écrit encore 10 s après l'annulation");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  say("moteur libre après", Date.now() - asked, "ms");
  expect((await ask(user("Réponds : prêt"))).done).toBe(true);
}, 180_000);

on("contexte obtenu rempli : une information cachée au milieu", async () => {
  const text = (lines: number) =>
    Array.from({ length: lines }, (_, i) => (i === Math.floor(lines / 2) ? "Le code du coffre est 7431-ZÈBRE." : `Ligne ${i} : le stock du rayon ${(i * 7919) % 997} compte ${(i * 104729) % 9973} pièces.`)).join("\n") +
    "\n\nQuel est le code du coffre ?";
  const count = async (lines: number) => {
    const res = await fetch(`${gateway}/v1/messages/count_tokens`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: PACK, ...user(text(lines)) }) });
    return ((await res.json()) as { input_tokens: number }).input_tokens;
  };
  expect(ctx).toBeGreaterThan(0);
  // Less what the answer may take.
  const wanted = ctx - 2048 - 512;
  let lines = Math.floor((wanted * 1000) / (await count(1000)));
  while ((await count(lines)) > wanted) lines = Math.floor(lines * 0.99);
  let least = Infinity;
  const watch = setInterval(() => void free().then((mib) => (least = Math.min(least, mib))), 1000);
  const { content, usage, timings, error } = await ask(user(text(lines)));
  clearInterval(watch);
  say("contexte", ctx, "; tokens lus", usage?.prompt_tokens ?? timings?.prompt_n, `à ${timings?.prompt_per_second?.toFixed(0)} tok/s`, `puis ${timings?.predicted_per_second?.toFixed(1)} tok/s ; VRAM libre au plus bas ${least} Mio`);
  expect(error).toBeUndefined();
  expect(content).toContain("7431");
}, 600_000);

on("moteur tué en pleine réponse : une erreur claire, plus aucun processus", async () => {
  const rows = await basalt.basaltProcesses();
  // The second basalt.exe: the one whose parent is Python.
  const engine = rows.find(([, parent, name]) => name === "basalt.exe" && rows.some(([pid, , above]) => pid === parent && above === "python.exe"))!;
  say("processus", rows.map(([pid, , name]) => `${name} ${pid}`).join(", "), "; moteur", engine[0]);
  expect(rows.length).toBe(4);
  const res = await call({ ...user("Raconte une très longue histoire."), max_tokens: 8000 });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (let i = 0; ; i++) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (i === 20) process.kill(engine[0], "SIGKILL");
  }
  const { error, done } = read(text);
  say("erreur reçue", error?.message);
  expect(error?.message).toBe(basalt.BASALT_DIED);
  expect(done).toBe(false);
  const deadline = Date.now() + 20_000;
  while ((await basalt.basaltProcesses()).length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await basalt.basaltProcesses()).toEqual([]);
}, 180_000);

on("demande suivante : llama.cpp répond", async () => {
  const { content, done } = await ask(user("Réponds en un mot : quelle est la capitale de la France ?"));
  const { engine: state } = await admin("GET", "status");
  say("état", state.state, state.modelId, state.notice);
  expect(done).toBe(true);
  expect(content).toMatch(/Paris/);
  expect(state).toMatchObject({ state: "ready", modelId: RELAY });
}, 400_000);

on("déchargement : la VRAM revient", async () => {
  const state = await admin("POST", "stop");
  expect(state.state).toBe("stopped");
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const now = await free();
  say("VRAM libre", now, "Mio, au départ", freeAtStart);
  expect(now).toBeGreaterThan(freeAtStart - 512);
}, 60_000);
