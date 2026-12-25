// Handing over to llama.cpp, through the whole plugin.
import { fakeModel, HOME, log, order, pluginBench } from "./helpers";
import { expect } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";

const { ask, gateway, llama, on, status, tried } = await pluginBench();

on("Basalt ne charge pas : un seul repli, après la fin de Basalt, puis plus aucun essai", async () => {
  order({ freeMiB: 100 });
  const res = await ask();
  expect(await res.text()).toContain("[DONE]");
  expect(tried().length).toBe(3);
  expect(log("llama").length).toBe(1);
  expect(log("llama")[0].at).toBeGreaterThan(Math.max(...log("server").map((e) => e.at)));
  expect(log("llama-request")[0].body!.model).toBe(llama.id);
  const { engine: state } = await status();
  expect(state.modelId).toBe(llama.id);
  expect(state.notice).toMatch(/pas assez de mémoire.*« Muse Glimmer 1\.5 30B — 16 Go.*llama\.cpp.*prochain démarrage/);
  await (await ask()).text();
  expect(tried().length).toBe(3);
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
    expect(tried().length).toBe(3);
  } finally {
    fakeModel(llama.main.localName);
  }
}, 60_000);
