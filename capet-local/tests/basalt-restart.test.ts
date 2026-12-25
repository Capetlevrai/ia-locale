// A plugin that died and left Basalt running: nothing loads before every process of it is gone.
import { alive, engineBench, ENGINE_PORT, HOME, log, order, pc, until } from "./helpers";
import { expect } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { basalt, engine, llama, loaded, on, plan, running, treeNoted } = await engineBench();
const state = join(HOME, "state.json");

/** Basalt as an earlier plugin left it: launcher and first Python dead, server and engine alive. */
async function leftover(): Promise<number[]> {
  writeFileSync(join(HOME, "k.txt"), "k");
  spawn(basalt.basaltExe()!, basalt.basaltArgs(plan(), { modelFile: "m", keyFile: join(HOME, "k.txt"), port: ENGINE_PORT, gpuIndex: 0, ctx: 32768, reserveMiB: 300, dflash: true }), { stdio: "ignore", env: basalt.basaltEnv() });
  await loaded();
  const tree = running().map((e) => e.pid);
  writeFileSync(state, JSON.stringify({ enginePid: tree[0], basaltTree: tree }));
  for (const role of ["launcher", "trampoline"]) process.kill(log(role)[0].pid, "SIGKILL");
  await until(() => running().length === 2);
  return running().map((e) => e.pid);
}

// First: the plugin has not looked yet, as when the user clicks before the gateway is up.
on("lancement demandé avant le nettoyage : refusé, rien n'est tué ni lancé", async () => {
  const left = await leftover();
  await expect(engine.start(plan({}, llama))).rejects.toThrow(/vérifie encore/);
  expect(left.every(alive)).toBe(true);
  expect(log("llama")).toEqual([]);
  // The look itself, and a load that doesn't wait for it: held back until it is done.
  const look = engine.killOrphan();
  await engine.start(plan({}, llama));
  expect(left.filter(alive)).toEqual([]);
  expect(log("llama").length).toBe(1);
  await look;
}, 60_000);

on("nettoyage refusé par Windows : aucun moteur ne se charge, le numéro est dit ; nouvel essai possible", async () => {
  const left = await leftover();
  pc.refuseKill = true;
  await engine.killOrphan();
  await expect(engine.start(plan({}, llama))).rejects.toThrow(new RegExp(`redémarrage de Paseo.*processus.*${left[0]}`));
  await expect(engine.start(plan())).rejects.toThrow(/redémarrage de Paseo/);
  expect(engine.engineStatus()).toMatchObject({ state: "error" });
  expect(engine.engineStatus().error).toMatch(/Gestionnaire des tâches/);
  expect(log("llama")).toEqual([]);
  expect(log("launcher").length).toBe(1);
  // Still written down, should Paseo restart again.
  expect(JSON.parse(readFileSync(state, "utf8")).basaltTree).toContain(left[0]);
  pc.refuseKill = false;
  await engine.start(plan({}, llama));
  expect(left.filter(alive)).toEqual([]);
  expect(engine.isReady()).toBe(true);
}, 90_000);

on("liste des processus bloquée : un nom suffit pour attendre, jamais pour tuer", async () => {
  const left = await leftover();
  pc.blind = true;
  await engine.killOrphan();
  const refusal: string = await engine.start(plan({}, llama)).then(() => "", (error: Error) => error.message);
  expect(refusal).toMatch(/redémarrage de Paseo/);
  // Nothing proves these numbers are Basalt's: none is given to stop by hand.
  expect(refusal).not.toMatch(/Gestionnaire|processus|\d/);
  expect(left.every(alive)).toBe(true);
  // A number Windows gave to another program since: neither killed nor in the way.
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await until(() => !!other.pid);
  pc.blind = false;
  await engine.start(plan({}, llama));
  await engine.stop();
  pc.blind = true;
  writeFileSync(state, JSON.stringify({ enginePid: other.pid, basaltTree: [other.pid] }));
  await engine.killOrphan();
  await engine.start(plan({}, llama));
  expect(alive(other.pid!)).toBe(true);
  other.kill();
}, 90_000);

on("processus finis, mémoire encore retenue : refusé à chaque essai, jusqu'à ce qu'elle revienne", async () => {
  const left = await leftover();
  pc.held = 9000;
  await engine.killOrphan();
  expect(left.filter(alive)).toEqual([]);
  for (let i = 0; i < 2; i++) await expect(engine.start(plan({}, llama))).rejects.toThrow(/pas encore rendu sa mémoire/);
  expect(log("llama")).toEqual([]);
  pc.held = 0;
  await engine.start(plan({}, llama));
  expect(engine.isReady()).toBe(true);
}, 60_000);

/** Another program reading a file: Windows won't delete it until it is done. */
async function hold(file: string): Promise<() => Promise<void>> {
  const reader = spawn("powershell.exe", ["-NoProfile", "-Command", "$f = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'Read'); 'ok'; Start-Sleep 60"], { env: { ...process.env, HELD_FILE: file }, stdio: ["ignore", "pipe", "ignore"] });
  let ready = false;
  reader.stdout.once("data", () => (ready = true));
  await until(() => ready);
  return async () => {
    reader.kill();
    await until(() => reader.exitCode !== null || reader.signalCode !== null);
  };
}

on("trace que Windows refuse d'effacer : ce chargement est refusé, le suivant réussit", async () => {
  await engine.start(plan());
  await treeNoted();
  let release = await hold(state);
  await expect(engine.start(plan({}, llama))).rejects.toThrow(/refusé d'effacer sa trace/);
  expect(running()).toEqual([]);
  await release();
  await engine.start(plan({}, llama));
  expect(engine.isReady()).toBe(true);
  await engine.stop();
  // The same for what an earlier plugin left.
  order({});
  await leftover();
  release = await hold(state);
  await engine.killOrphan();
  await expect(engine.start(plan({}, llama))).rejects.toThrow(/refusé d'effacer sa trace/);
  await release();
  await engine.start(plan({}, llama));
  expect(engine.isReady()).toBe(true);
}, 90_000);

on("sans trace de Basalt : aucune recherche, aucun délai", async () => {
  await engine.start(plan({}, llama));
  expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ enginePid: log("llama")[0].pid });
  const before = pc.lists;
  await basalt.killBasaltOrphan();
  await basalt.settleBasalt();
  expect(pc.lists).toBe(before);
  // And a Basalt stopped normally leaves none.
  await engine.start(plan());
  expect(existsSync(state)).toBe(true);
  await engine.stop();
  expect(existsSync(state)).toBe(false);
}, 60_000);
