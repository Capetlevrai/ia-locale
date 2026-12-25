// Qwen4 non censuré : les poids d'avant (un seul fichier) servent encore, les nouveaux arrivent en deux.
import { card, fakeModel, HOME } from "./helpers";
import { expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { LocalSettingsSchema } from "../shared/settings";
import { MODELS } from "../server/catalog";
import * as engine from "../server/engine";

mkdirSync(join(HOME, "models"), { recursive: true });
const both = MODELS.filter((m) => m.wholeName);
const args = (m: (typeof both)[number]) =>
  engine.buildArgs(engine.makePlan(m, "x", "cuda-13.5", LocalSettingsSchema.parse({ modelId: m.id }), "r", card(), null), 1024, false, null);
const after = (list: string[], name: string) => list[list.indexOf(name) + 1];

test("un fichier, deux fichiers, ou les deux", () => {
  expect(both.length).toBe(2);
  for (const m of both) {
    const [one, table, whole] = [m.main.localName, m.ple!.localName, m.wholeName!].map((name) => join(HOME, "models", name));
    fakeModel(m.wholeName!);
    expect(after(args(m), "-m")).toBe(whole);
    expect(args(m)).not.toContain("--ple");
    // La première moitié seule ne suffit pas.
    fakeModel(m.main.localName);
    expect(after(args(m), "-m")).toBe(whole);
    fakeModel(m.ple!.localName);
    expect(after(args(m), "-m")).toBe(one);
    expect(after(args(m), "--ple")).toBe(table);
    rmSync(whole);
    expect(engine.wholeFile(m)).toBe(null);
  }
});
