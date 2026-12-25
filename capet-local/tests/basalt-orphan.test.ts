// Processes that lost the one above them.
import { alive, engineBench, ENGINE_PORT, HOME, log, order, until } from "./helpers";
import { expect } from "bun:test";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const { basalt, engine, loaded, on, plan, running, treeNoted } = await engineBench();

on("serveur Python mort en service : tout s'arrête", async () => {
  await engine.start(plan());
  await treeNoted();
  process.kill(log("server")[0].pid, "SIGKILL");
  await until(() => engine.engineStatus().state === "error");
  await until(() => running().length === 0);
}, 30_000);

on("plugin disparu : au démarrage suivant, son Basalt est arrêté et lui seul", async () => {
  const start = (args: string[]) => spawn(basalt.basaltExe()!, args, { stdio: "ignore", env: basalt.basaltEnv() });
  writeFileSync(join(HOME, "k.txt"), "k");
  const orphan = start(basalt.basaltArgs(plan(), { modelFile: "m", keyFile: join(HOME, "k.txt"), port: ENGINE_PORT, gpuIndex: 0, ctx: 32768, reserveMiB: 1024, dflash: true }));
  await loaded();
  // One the plugin did not record, as a copy started by hand would be.
  const stranger = start(["--serve"]);
  await until(() => log("engine").length === 2);
  writeFileSync(join(HOME, "state.json"), JSON.stringify({ enginePid: orphan.pid, basaltTree: [orphan.pid] }));
  await engine.killOrphan();
  expect(running().map((e) => e.pid)).toEqual([stranger.pid!]);

  // A recorded number that Windows has since given to another program: left alone.
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await until(() => !!other.pid);
  writeFileSync(join(HOME, "state.json"), JSON.stringify({ enginePid: other.pid, basaltTree: [other.pid] }));
  await engine.killOrphan();
  expect(alive(other.pid!)).toBe(true);
  expect(alive(stranger.pid!)).toBe(true);
  other.kill();
  stranger.kill();
}, 40_000);
