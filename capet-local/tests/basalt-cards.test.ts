// The models the page lists, card by card, through the whole plugin.
import { card, fakeModel, HOME, installFakeBasalt, llamaFor, pc, pluginBench, WINDOWS } from "./helpers";
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { BASALT_JOB } from "../server/basalt-install";
import { startJob } from "../server/download";
import { LocalSettingsSchema } from "../shared/settings";

const { ask, gateway, llama, pack, rpc, settings, status } = await pluginBench();

test("cartes non prévues : Basalt n'apparaît nulle part, rien d'autre ne change", async () => {
  const ids = async (gpu: Parameters<typeof card>[0]) => {
    pc.gpu = card(gpu);
    await new Promise((resolve) => setTimeout(resolve, 2100)); // The plugin keeps a reading 2 s.
    const { models } = await status();
    return { all: models.map((m: any) => m.id) as string[], recommended: models.filter((m: any) => m.tier === "recommended").map((m: any) => m.id) as string[] };
  };
  settings.values = LocalSettingsSchema.parse({});
  rmSync(join(HOME, "models", pack.main.localName), { force: true });
  const old = await ids({ computeCap: 8.9, name: "NVIDIA GeForce RTX 4080", vramTotalMiB: 16376 });
  const amd = await ids({ vendor: "amd", index: -1, computeCap: 0, driverMajor: undefined, name: "AMD Radeon RX 7800 XT", vramTotalMiB: 16368 });
  const stale = await ids({ driverMajor: 579 });
  const rtx50 = await ids({});
  for (const list of [old, amd, stale]) expect(list.all.some((id) => id.includes("basalt"))).toBe(false);
  expect(rtx50.all.filter((id) => id.includes("basalt")).length).toBe(WINDOWS && process.arch === "x64" ? 4 : 0);
  expect(rtx50.all.filter((id) => !id.includes("basalt"))).toEqual(stale.all);
  // 16 GB of VRAM and enough RAM: the tested pack is recommended, and first. Otherwise nothing moves.
  const ram = Math.round(totalmem() / 1024 ** 3);
  if (WINDOWS && process.arch === "x64" && ram >= 24) {
    expect(rtx50.recommended).toEqual([pack.id]);
    expect(rtx50.all[0]).toBe(pack.id);
  } else expect(rtx50.recommended).toEqual(stale.recommended);
  expect(stale.recommended.length).toBe(1);
  // The other sizes of RTX 50 keep the recommendation they had, with or without Basalt.
  for (const vramTotalMiB of [8151, 12227, 24463, 32607]) {
    const now = await ids({ vramTotalMiB });
    const before = await ids({ vramTotalMiB, driverMajor: 579 });
    expect(now.recommended).toEqual(before.recommended);
    expect(now.recommended.some((id) => id.includes("basalt"))).toBe(false);
    expect(now.all[0]).toBe(before.all[0]);
  }
}, 40_000);

test("première installation : le conseil suit la carte, le choix déjà fait ne bouge pas", async () => {
  if (!WINDOWS || process.arch !== "x64") return;
  rmSync(join(HOME, "models", pack.main.localName), { force: true });
  pc.gpu = card();
  await llamaFor(pc.gpu);
  await new Promise((resolve) => setTimeout(resolve, 2100));
  // Already on llama.cpp: a star elsewhere, and still the same model that serves.
  settings.values = LocalSettingsSchema.parse({ modelId: llama.id });
  expect(await (await ask({ model: "local" })).text()).toContain("[DONE]");
  expect((await status()).engine).toMatchObject({ state: "ready", modelId: llama.id });
  expect(settings.values.modelId).toBe(llama.id);
  // Its engine fails to install and nothing else is there: says what to install.
  const runtime = join(HOME, "runtime", "basalt-v0.11.0");
  rmSync(runtime, { recursive: true, force: true });
  const install = (error?: string) => startJob(BASALT_JOB, "Moteur Basalt", [], async () => {
    if (error) throw new Error(error);
  });
  try {
    await install("Réseau coupé.");
    const { models } = await status();
    const listed = models.find((m: any) => m.id === pack.id);
    expect(listed.download.state).toBe("error");
    expect(listed.download.error).toMatch(/^Réseau coupé\. Pour t'en passer : installe « Muse Glimmer 1\.5 30B — 16 Go/);
    await install("Annulé");
    expect((await status()).models.find((m: any) => m.id === pack.id).download.error).toBe("Annulé");
  } finally {
    await install();
    await installFakeBasalt();
  }
}, 40_000);

test("paquet déjà là, carte devenue incompatible : plus rien que la suppression", async () => {
  if (!WINDOWS || process.arch !== "x64") return;
  fakeModel(pack.main.localName, 1000);
  const look = async (gpu: Parameters<typeof card>[0]) => {
    pc.gpu = card(gpu);
    await new Promise((resolve) => setTimeout(resolve, 2100));
    const { data } = (await (await fetch(`${gateway}/v1/models`)).json()) as { data: { id: string }[] };
    const listed = (await status()).models.find((m: any) => m.id === pack.id);
    return { offered: data.some((m) => m.id === pack.id), listed };
  };
  settings.values = LocalSettingsSchema.parse({});
  const good = await look({});
  expect(good.offered).toBe(true);
  expect(good.listed).toMatchObject({ installed: true, deleteOnly: false });
  // The drafter is in the pack: nothing to download, and it is on.
  expect(good.listed).toMatchObject({ dflashInstalled: true, dflashActive: true, features: { dflash: true, dflashLabel: "DFlash-2" } });
  const stale = await look({ driverMajor: 579 });
  expect(stale.offered).toBe(false);
  expect(stale.listed).toMatchObject({ installed: true, deleteOnly: true, freesBytes: 1000 });
}, 20_000);

test("paquet encore choisi, pilote revenu trop ancien : un autre modèle sert, et il se supprime", async () => {
  if (!WINDOWS || process.arch !== "x64") return;
  fakeModel(pack.main.localName, 1000);
  settings.values = LocalSettingsSchema.parse({ modelId: pack.id });
  pc.gpu = card({ driverMajor: 579 });
  await llamaFor(pc.gpu);
  await new Promise((resolve) => setTimeout(resolve, 2100));
  const before = await status();
  expect(before.standInId).toBe(llama.id);
  expect(before.runtime.installed).toBe(true);
  expect(before.runtime.label).not.toMatch(/Basalt/);
  expect(await (await ask({ model: "local" })).text()).toContain("[DONE]");
  expect((await status()).engine).toMatchObject({ state: "ready", modelId: llama.id });
  expect(await rpc("local.delete-model", { modelId: pack.id })).toMatchObject({ ok: true });
  // Its file gone, the saved choice still names it: nothing gets stuck.
  expect((await status()).standInId).toBe(llama.id);
  expect((await ask({ model: "local" })).status).toBe(200);
  // Muse gone too: nothing serves, and the page says so instead of showing Basalt.
  rmSync(join(HOME, "models", llama.main.localName));
  expect((await status()).standInId).toBeNull();
}, 40_000);
