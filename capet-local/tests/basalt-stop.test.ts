// Stopping Basalt: asked for, replaced, or not asked for at all.
import { alive, card, engineBench, log, order, pc, until } from "./helpers";
import { expect } from "bun:test";

const { basalt, engine, llama, loaded, on, pack, plan, running, treeNoted } = await engineBench();

on("remplacé pendant son chargement : l'ancien arbre est parti avant que llama.cpp démarre", async () => {
  order({ neverLoads: true });
  const first = engine.start(plan()).catch((e: Error) => e.message);
  await loaded();
  const old = running().map((e) => e.pid);
  const second = engine.start(plan({}, llama));
  await until(() => log("llama").length > 0, 20_000);
  expect(old.length).toBe(4);
  // Every one of the four was gone before the other engine's first line.
  expect(old.filter(alive)).toEqual([]);
  await second;
  expect(await first).toMatch(/remplacé/);
  expect(engine.currentPlan()?.model.id).toBe(llama.id);
  expect(basalt.basaltFailed(pack.id)).toBeNull();
}, 40_000);

on("arrêté pendant son chargement : tout part, et ce n'est pas une panne", async () => {
  order({ neverLoads: true });
  const start = engine.start(plan()).catch((e: Error) => e.message);
  await loaded();
  await engine.stop();
  expect(running()).toEqual([]);
  expect(await start).toMatch(/arrêté/);
  expect(engine.engineStatus().state).toBe("stopped");
  expect(basalt.basaltFailed(pack.id)).toBeNull();
  expect(log("launcher").length).toBe(1);
}, 30_000);

on("lanceur mort en service : panne retenue, survivants arrêtés sans attendre", async () => {
  await engine.start(plan());
  await treeNoted();
  process.kill(log("launcher")[0].pid, "SIGKILL");
  await until(() => engine.engineStatus().state === "error");
  expect(engine.engineStatus().error).toMatch(/Basalt s'est arrêté/);
  expect(basalt.basaltFailed(pack.id)).toMatch(/inattendue/);
  await until(() => running().length === 0);
}, 30_000);

on("la VRAM est attendue après l'arrêt", async () => {
  await engine.start(plan());
  let reads = 0;
  pc.onGpuRead = () => (pc.gpu = card({ vramFreeMiB: ++reads < 3 ? 3000 + reads * 1000 : 15700 }));
  await engine.stop();
  expect(reads).toBe(3);
}, 30_000);

on("arrêt demandé avant que le premier processus existe : rien ne démarre", async () => {
  const start = engine.start(plan()).catch((e: Error) => e.message);
  await until(() => engine.engineStatus().state === "starting");
  await engine.stop();
  expect(await start).toMatch(/arrêté/);
  expect(log("launcher")).toEqual([]);
  expect(engine.engineStatus().state).toBe("stopped");
  expect(basalt.basaltFailed(pack.id)).toBeNull();
}, 30_000);

on("arrêt demandé entre deux essais : pas de deuxième essai", async () => {
  order({ freeMiB: 100 });
  const start = engine.start(plan()).catch((e: Error) => e.message);
  await until(() => log("server").length === 1);
  // The first try is over; its memory is being read again.
  await new Promise<void>((resolve) => (pc.onGpuRead = resolve));
  await engine.stop();
  expect(await start).toMatch(/arrêté/);
  expect(log("launcher").length).toBe(1);
  expect(engine.engineStatus().state).toBe("stopped");
  expect(basalt.basaltFailed(pack.id)).toBeNull();
}, 30_000);

on("arrêté puis redemandé aussitôt : le nouveau chargement aboutit", async () => {
  const first = engine.start(plan()).catch((e: Error) => e.message);
  await until(() => engine.engineStatus().state === "starting");
  await engine.stop();
  await engine.start(plan());
  expect(await first).toMatch(/arrêté|remplacé/);
  expect(engine.isReady()).toBe(true);
  expect(log("launcher").length).toBe(1);
}, 30_000);
