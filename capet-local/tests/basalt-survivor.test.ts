// A Basalt that won't go, or whose memory doesn't come back: nothing else may load over it.
import { alive, card, engineBench, log, pc } from "./helpers";
import { expect } from "bun:test";

const { engine, llama, on, plan, running, treeNoted } = await engineBench();

on("Windows refuse l'arrêt : message clair, rien d'autre ne se charge ; puis tout rentre dans l'ordre", async () => {
  await engine.start(plan());
  await treeNoted();
  pc.refuseKill = true;
  await engine.stop();
  const left = running().filter((e) => e.role !== "launcher").map((e) => e.pid);
  expect(left.length).toBeGreaterThan(0);
  expect(engine.engineStatus().state).toBe("error");
  expect(engine.engineStatus().error).toMatch(/pas pu être arrêté en entier \(processus [\d, ]+\)/);
  await expect(engine.start(plan({}, llama))).rejects.toThrow(/pas pu être arrêté en entier/);
  expect(log("llama")).toEqual([]);
  pc.refuseKill = false;
  await engine.start(plan({}, llama));
  expect(left.filter(alive)).toEqual([]);
  expect(engine.currentPlan()?.model.id).toBe(llama.id);
}, 90_000);

on("VRAM basse et stable : un jeu ne bloque rien, une mémoire encore à nous si", async () => {
  await engine.start(plan());
  await treeNoted();
  pc.gpu = card({ vramFreeMiB: 9000 });
  pc.held = 9000;
  await expect(engine.start(plan({}, llama))).rejects.toThrow(/pas encore rendu sa mémoire/);
  expect(running()).toEqual([]);
  expect(log("llama")).toEqual([]);
  pc.held = 0;
  await engine.start(plan({}, llama));
  expect(log("llama").length).toBe(1);
}, 60_000);
