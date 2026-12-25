// Loading Basalt: the ladder, readiness, and what is not our engine.
import { card, engineBench, ENGINE_PORT, HOME, log, order, pc } from "./helpers";
import { expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const { basalt, engine, on, plan, running, tried } = await engineBench();

on("charge du premier coup, lit le contexte réel, puis tout l'arbre disparaît", async () => {
  order({ freeMiB: 1984 });
  await engine.start(plan());
  expect(engine.isReady()).toBe(true);
  expect(engine.engineStatus().ctx).toBe(65536);
  expect(engine.engineStatus().error).toBeNull();
  expect(engine.engineStatus().notice).toBeNull();
  expect(tried()).toEqual([[65536, 300, 16]]);
  expect(running().length).toBe(4);
  const [launcher] = log("launcher");
  // Its logs go in our folder, its key in a file already deleted, never in a list of arguments or a log.
  expect(launcher.profile).toBe(join(HOME, "logs", "basalt"));
  expect(launcher.cuda).toBeNull();
  expect(JSON.stringify(launcher.args)).not.toContain(basalt.BASALT_KEY);
  expect(existsSync(join(HOME, "basalt-key.txt"))).toBe(false);
  expect(readFileSync(join(HOME, "logs", "basalt.log"), "utf8")).not.toContain(basalt.BASALT_KEY);
  await engine.stop();
  expect(running()).toEqual([]);
  expect(await basalt.portBusy(ENGINE_PORT)).toBe(false);
}, 30_000);

on("contexte refusé : descend, coupe DFlash en dernier, et le dit", async () => {
  order({ freeMiB: 1000 });
  await engine.start(plan());
  expect(tried()).toEqual([[65536, 300, 16], [49152, 300, 16], [32768, 300, 16], [65536, 1024, 0]]);
  expect(engine.engineStatus().notice).toMatch(/DFlash-2 est coupé/);
  expect(engine.engineStatus().speculative).toBe("none");
}, 40_000);

on("64K refusé pour 11 Mio, comme sur la vraie carte : 48K, DFlash gardé", async () => {
  // What nvidia-smi said then: by our own sum, neither would fit.
  pc.gpu = card({ vramUsedMiB: 1143, vramFreeMiB: 14861 });
  order({ freeMiB: 1946 });
  await engine.start(plan());
  expect(tried()).toEqual([[65536, 300, 16], [49152, 300, 16]]);
  expect(engine.engineStatus().ctx).toBe(49152);
  expect(engine.engineStatus().speculative).toBe("dflash");
  expect(engine.engineStatus().notice).toMatch(/contexte de 48K/);
}, 30_000);

on("OBS ouvert : une réserve de 2,5 Gio, et on le dit", async () => {
  pc.streaming = "OBS";
  await engine.start(plan());
  expect(tried()).toEqual([[32768, 2560, 0]]);
  expect(engine.engineStatus().notice).toMatch(/OBS détecté : 2,5 Gio.*DFlash-2 est coupé/);
}, 30_000);

on("carte de 24 Go : 128K, réserve de 1 Gio", async () => {
  pc.gpu = card({ vramTotalMiB: 24463, vramFreeMiB: 23000 });
  await engine.start(plan());
  expect(tried()).toEqual([[131072, 1024, 16]]);
}, 30_000);
