// Qwen4 non censuré : les poids d'avant (un seul fichier) servent encore, les nouveaux arrivent en deux.
import { card, fakeModel, HOME } from "./helpers";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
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

test("supprimer un autre Qwen4 garde le projecteur de l'ancien fichier unique", async () => {
  const [old, other] = both;
  expect(old.mmproj!.localName).toBe(other.mmproj!.localName);
  for (const name of [old.wholeName!, old.mmproj!.localName, other.main.localName, other.ple!.localName]) fakeModel(name);
  for (const name of [old.main.localName, old.ple!.localName]) rmSync(join(HOME, "models", name), { force: true });
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<{ ok: boolean }>>();
  const contribute = (await import("../index.server")).default;
  const store = { read: async () => ({ status: "ready", values: LocalSettingsSchema.parse({ modelId: old.id }), revision: "1" }), subscribe: () => () => {} };
  const close = contribute({ registerSettings: () => store, handle: (rpc: { name: string }, run: never) => void handlers.set(rpc.name, run), before() {}, on() {} } as never) as () => unknown;
  try {
    const run = [...handlers].find(([name]) => /delete/i.test(name))![1];
    expect(await run({ modelId: other.id }, {})).toMatchObject({ ok: true });
    expect(existsSync(join(HOME, "models", old.mmproj!.localName))).toBe(true);
    expect(existsSync(join(HOME, "models", old.wholeName!))).toBe(true);
    expect(existsSync(join(HOME, "models", other.main.localName))).toBe(false);
    expect(existsSync(join(HOME, "models", other.ple!.localName))).toBe(false);
  } finally {
    await close();
  }
});
