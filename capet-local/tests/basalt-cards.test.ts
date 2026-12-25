// The models the page lists, card by card, through the whole plugin.
import { card, HOME, pc, pluginBench, WINDOWS } from "./helpers";
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { LocalSettingsSchema } from "../shared/settings";

const { pack, settings, status } = await pluginBench();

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
  // An option: same list before it, same recommendation as without it.
  expect(rtx50.all.filter((id) => !id.includes("basalt"))).toEqual(stale.all);
  expect(rtx50.recommended).toEqual(stale.recommended);
  expect(rtx50.recommended.length).toBe(1);
}, 20_000);
