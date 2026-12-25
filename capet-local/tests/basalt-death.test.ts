// The engine alone dies, its Python server stays up and says so politely: nobody may miss it.
import { alive, log, pluginBench, until } from "./helpers";
import { expect } from "bun:test";

const { ask, basalt, engine, llama, on, pack, running, status, treeNoted } = await pluginBench();
const say = (word: string, over: object = {}) => ({ messages: [{ role: "user", content: word }], ...over });

on("moteur mort seul, erreur suivie de [DONE] : notre erreur, tout s'arrête, llama.cpp prend la suite", async () => {
  await (await ask()).text();
  await treeNoted();
  const tree = running().map((e) => e.pid);
  expect(tree.length).toBe(4);
  const text = await (await ask(say("casse"))).text();
  expect(text).toContain('"content":"é "');
  expect(text).toContain(basalt.BASALT_DIED);
  expect(text).not.toContain("[DONE]");
  expect(text).not.toContain("restarts it");
  expect(engine.isReady()).toBe(false);
  expect(basalt.basaltFailed(pack.id)).toMatch(/inattendue/);
  expect(await (await ask()).text()).toContain("[DONE]");
  const [relay] = log("llama");
  expect(tree.filter(alive)).toEqual([]);
  expect(relay.at).toBeGreaterThan(log("engine")[0].at);
  // Neither replayed, nor started again behind our back.
  expect(log("basalt-request").length).toBe(2);
  expect(log("engine").length).toBe(1);
  expect(log("llama-request").length).toBe(1);
  // Its key is its own.
  expect(log("llama-request")[0].auth).not.toBe(`Bearer ${basalt.BASALT_KEY}`);
  expect((await status()).engine).toMatchObject({ state: "ready", modelId: llama.id });
}, 60_000);

on("moteur mort sans demande en cours : vu quand même", async () => {
  await (await ask()).text();
  await treeNoted();
  process.kill(log("engine")[0].pid, "SIGKILL");
  await until(() => !engine.isReady(), 3000);
  await until(() => running().length === 0);
  expect(log("engine").length).toBe(1);
  expect(basalt.basaltFailed(pack.id)).toMatch(/inattendue/);
}, 40_000);

on("réponse d'un bloc : un 503 dans nos mots", async () => {
  await (await ask()).text();
  const res = await ask(say("casse", { stream: false }));
  expect(res.status).toBe(503);
  expect(((await res.json()) as any).error.message).toBe(basalt.BASALT_DIED);
}, 40_000);
