// Handing over to llama.cpp, through the whole plugin.
import { card, fakeModel, HOME, installFakeBasalt, llamaFor, log, order, pc, pluginBench } from "./helpers";
import { expect } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findModel } from "../server/catalog";
import { LocalSettingsSchema } from "../shared/settings";

const { ask, gateway, llama, on, pack, settings, status, tried } = await pluginBench();

on("Basalt ne charge pas : un seul repli, après la fin de Basalt, puis plus aucun essai", async () => {
  order({ freeMiB: 100 });
  const res = await ask();
  expect(await res.text()).toContain("[DONE]");
  expect(tried().length).toBe(4);
  expect(log("llama").length).toBe(1);
  expect(log("llama")[0].at).toBeGreaterThan(Math.max(...log("server").map((e) => e.at)));
  expect(log("llama-request")[0].body!.model).toBe(llama.id);
  const { engine: state } = await status();
  expect(state.modelId).toBe(llama.id);
  expect(state.notice).toMatch(/pas assez de mémoire.*« Muse Glimmer 1\.5 30B — 16 Go.*llama\.cpp.*prochain démarrage/);
  await (await ask()).text();
  expect(tried().length).toBe(4);
  expect(log("llama").length).toBe(1);
  // llama.cpp keeps every route it had.
  expect((await fetch(`${gateway}/props`)).status).toBe(200);
}, 60_000);

on("rien pour le remplacer : dit quoi installer, sans boucle", async () => {
  rmSync(join(HOME, "models", llama.main.localName));
  try {
    order({ freeMiB: 100 });
    const res = await ask();
    expect(res.status).toBe(503);
    expect(await res.text()).toMatch(/Installe « Muse Glimmer 1\.5 30B — 16 Go/);
    expect((await status()).engine.error).toMatch(/Installe « Muse Glimmer/);
    expect((await ask()).status).toBe(503);
    expect(tried().length).toBe(4);
  } finally {
    fakeModel(llama.main.localName);
  }
}, 60_000);

on("RTX 5090, budget de 15 Go : Muse 24 Go n'y tient pas, Muse 16 Go prend le relais", async () => {
  const big = findModel("muse-glimmer-1.5-30b-24")!;
  const saved = settings.values;
  fakeModel(big.main.localName);
  pc.gpu = card({ name: "NVIDIA GeForce RTX 5090", vramTotalMiB: 32607, vramFreeMiB: 31000 });
  await new Promise((resolve) => setTimeout(resolve, 2100)); // The plugin keeps a reading 2 s.
  try {
    settings.values = LocalSettingsSchema.parse({ modelId: pack.id, contextMode: "budget", vramBudgetGb: 15 });
    order({ freeMiB: 100 });
    expect(await (await ask()).text()).toContain("[DONE]");
    expect(tried().length).toBeGreaterThan(0);
    expect((await status()).engine).toMatchObject({ state: "ready", modelId: llama.id });
    // Without that budget, the 24 GB one comes first.
    settings.values = LocalSettingsSchema.parse({ modelId: pack.id });
    expect(await (await ask()).text()).toContain("[DONE]");
    expect((await status()).engine).toMatchObject({ state: "ready", modelId: big.id });
  } finally {
    settings.values = saved;
    rmSync(join(HOME, "models", big.main.localName));
  }
}, 60_000);

on("programme refusé par Windows : llama.cpp prend le relais, avec le motif", async () => {
  const exe = join(HOME, "runtime", "basalt-v0.11.0", "bin", "basalt.exe");
  // Another file, not other contents: this one shares them with every fake program.
  rmSync(exe);
  writeFileSync(exe, "pas un programme");
  try {
    expect(await (await ask()).text()).toContain("[DONE]");
    const { engine: state } = await status();
    expect(state).toMatchObject({ state: "ready", modelId: llama.id });
    expect(state.notice).toMatch(/Windows n'a pas pu lancer Basalt.*llama\.cpp/);
  } finally {
    rmSync(exe);
    await installFakeBasalt();
  }
}, 60_000);

on("une autre carte prend la place entre le choix et le lancement : Basalt n'est pas lancé, llama.cpp sert", async () => {
  await new Promise((resolve) => setTimeout(resolve, 2100)); // The plugin keeps a reading 2 s.
  const older = card({ name: "NVIDIA GeForce RTX 3090", computeCap: 8.6, vramTotalMiB: 24576, vramFreeMiB: 24000 });
  await llamaFor(older);
  let reads = 0;
  pc.onGpuRead = () => {
    if (++reads === 2) pc.gpu = older;
  };
  expect(await (await ask()).text()).toContain("[DONE]");
  expect(reads).toBeGreaterThan(1);
  expect(tried()).toEqual([]);
  const { engine: state } = await status();
  expect(state.modelId).toBe(llama.id);
  expect(state.notice).toMatch(/RTX 50.*« Muse Glimmer 1\.5 30B — 16 Go.*llama\.cpp/);
}, 60_000);

on("mémoire de Windows limitée pendant le repli : le motif du remplacement reste affiché", async () => {
  await new Promise((resolve) => setTimeout(resolve, 2100)); // The plugin keeps a reading 2 s.
  pc.vm = { limitMiB: 40000, usedMiB: 39000 };
  order({ freeMiB: 100 });
  expect(await (await ask()).text()).toContain("[DONE]");
  const { engine: state } = await status();
  expect(state).toMatchObject({ state: "ready", modelId: llama.id });
  expect(state.notice).toMatch(/pas assez de mémoire.*llama\.cpp.*sert à la place.*Mémoire de Windows très limitée/);
}, 60_000);
