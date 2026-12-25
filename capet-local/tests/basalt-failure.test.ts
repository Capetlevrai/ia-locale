// Basalt that can't load: a clear message, a bounded number of starts, nothing left behind.
import { engineBench, ENGINE_PORT, HOME, installFakeBasalt, log, order } from "./helpers";
import { expect } from "bun:test";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const { basalt, engine, light, on, pack, plan, running, tried } = await engineBench();

on("rien ne tient : quatre essais, une erreur claire, une panne retenue pour ce paquet seul", async () => {
  // The engine's own exit code, without its text (its launcher usually hides it behind 1).
  order({ exit: 78 });
  await expect(engine.start(plan())).rejects.toThrow(/pas assez de mémoire libre/);
  expect(tried().length).toBe(4);
  expect(engine.engineStatus().state).toBe("error");
  expect(basalt.basaltFailed(pack.id)).toMatch(/mémoire libre/);
  expect(basalt.basaltFailed(light.id)).toBeNull();
  expect(running()).toEqual([]);
}, 60_000);

on("cuBLAS absent : un seul essai, le moteur entier est écarté", async () => {
  order({ output: "error: cuBLAS 13 did not load", exit: 1 });
  await expect(engine.start(plan())).rejects.toThrow(/cuBLAS/);
  expect(tried().length).toBe(1);
  expect(basalt.basaltFailed(light.id)).toMatch(/cuBLAS/);
}, 30_000);

on("programme disparu entre le choix et le lancement : une panne dite, pas un plantage", async () => {
  const next = plan();
  rmSync(join(HOME, "runtime", "basalt-v0.11.0", "bin", "basalt.exe"));
  try {
    await expect(engine.start(next)).rejects.toThrow(/Windows n'a pas pu lancer Basalt/);
    expect(basalt.basaltFailed(light.id)).toMatch(/pas pu lancer/);
    expect(engine.engineStatus().state).toBe("error");
  } finally {
    await installFakeBasalt();
  }
}, 30_000);

on("port pris par un autre programme : message clair, programme intact, Basalt non lancé", async () => {
  const other = createServer((_req, res) => res.end(JSON.stringify({ status: "ok", loaded: true })));
  await new Promise<void>((resolve) => other.listen(ENGINE_PORT, "127.0.0.1", resolve));
  try {
    await expect(engine.start(plan())).rejects.toThrow(/port \d+.*autre programme/);
    expect(log("launcher")).toEqual([]);
    expect(basalt.basaltFailed(pack.id)).toBeNull();
    expect((await fetch(`http://127.0.0.1:${ENGINE_PORT}/health`)).status).toBe(200);
  } finally {
    other.closeAllConnections();
    await new Promise<void>((resolve) => other.close(() => resolve()));
  }
}, 30_000);

on("prêt : ni un autre modèle, ni un moteur sans clé, ni un autre programme", async () => {
  const proc = { pid: 1, exitCode: null, signalCode: null } as never;
  const answers = { health: {} as object, code: 200, list: "", open: false };
  const server = createServer((req, res) => {
    const allowed = answers.open || req.headers.authorization === "Bearer k";
    res.statusCode = req.url === "/health" ? answers.code : allowed ? 200 : 401;
    res.end(JSON.stringify(req.url === "/health" ? answers.health : { data: [{ id: answers.list }] }));
  });
  await new Promise<void>((resolve) => server.listen(ENGINE_PORT, "127.0.0.1", resolve));
  const wait = () => basalt.waitBasaltReady(proc, { port: ENGINE_PORT, key: "k", modelId: "m", timeoutMs: 400, pollMs: 50 });
  const good = { service: "basalt", model: "m", loaded: true, loading: false, max_context: 4096 };
  try {
    Object.assign(answers, { health: good, list: "m" });
    expect(await wait()).toBe(4096);
    for (const bad of [{ health: { ...good, loaded: false } }, { health: { ...good, model: "x" } }, { list: "x" }, { code: 503 }]) {
      Object.assign(answers, { health: good, code: 200, list: "m" }, bad);
      await expect(wait()).rejects.toThrow(/trop de temps/);
    }
    Object.assign(answers, { health: good, code: 200, list: "m", open: true });
    await expect(wait()).rejects.toThrow(/sans demander sa clé/);
    Object.assign(answers, { health: { status: "ok" }, open: false });
    await expect(wait()).rejects.toThrow(/autre programme/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 20_000);
