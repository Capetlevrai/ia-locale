// IA locale sans Paseo : fait tourner le plugin capet-local tel quel pour Orca, ou pour tout
// agent Oh My Pi lancé à la main. Mêmes passerelle (http://127.0.0.1:8190/v1), moteur, garde-fous
// et configuration OMP qu'avec Paseo ; ce fichier ne remplace que l'hôte.
//
//   bun run serve.ts          (depuis ce dossier : bunfig.toml charge preload.ts)
//
// Réglages : <dossier des données>/settings.json, au format de Paseo ({ "version": 1, "values": {…} }),
// mêmes clés que la page IA locale (shared/settings.ts). Relus dès qu'ils changent.
import type { PluginServerContext, PluginSettings, PluginSettingsState } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, watchFile } from "node:fs";
import { join } from "node:path";
import type { output, ZodType } from "zod";
import contribute from "../index.server";
import { paths } from "../server/paths";
import { setSettingsFile } from "../server/settings-file";

export const SETTINGS_FILE = join(paths.base, "settings.json");

function readSettingsFile(): { text: string; values: unknown } {
  const text = existsSync(SETTINGS_FILE) ? readFileSync(SETTINGS_FILE, "utf8").replace(/^\uFEFF/, "") /* BOM laissé par certains éditeurs */ : "{}";
  const json = JSON.parse(text) as { values?: unknown };
  return { text, values: json.values ?? {} };
}

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

/**
 * What Paseo gives the plugin, as far as it is used without Paseo: settings from a file.
 * No Paseo client exists here: hooks and RPCs, which serve Paseo's agents and screens, are
 * accepted and never called. The plugin works without them (gateway, engine, OMP config).
 */
const host: PluginServerContext = {
  registerSettings<Schema extends ZodType>(definition: { schema: Schema }): PluginSettings<Schema> {
    const read = async (): Promise<PluginSettingsState<Schema>> => {
      try {
        const file = readSettingsFile();
        const revision = createHash("sha1").update(file.text).digest("hex").slice(0, 12);
        const parsed = definition.schema.safeParse(file.values);
        if (parsed.success) return { status: "ready", revision, values: parsed.data as output<Schema> };
        return { status: "invalid", revision, error: parsed.error.message };
      } catch (error) {
        return { status: "invalid", revision: "", error: `${SETTINGS_FILE} illisible : ${error instanceof Error ? error.message : String(error)}` };
      }
    };
    return {
      read,
      subscribe(listener) {
        const run = () => void read().then(listener);
        listeners.add(run);
        return () => {
          listeners.delete(run);
        };
      },
    };
  },
  handle() {},
  on() {
    return () => {};
  },
  before() {
    return () => {};
  },
  registerProvider() {},
  registerUsageSource() {},
};

setSettingsFile(SETTINGS_FILE);
const dispose = contribute(host);
watchFile(SETTINGS_FILE, { interval: 2000 }, notify);
// The plugin writes OMP's config when the settings change or a model loads. Here nothing
// changes at startup: ask once now, and again until a downloaded model lets it do so.
const ompConfig = join(paths.omp, "config.yml");
setTimeout(notify, 1500);
const retry = setInterval(() => (existsSync(ompConfig) ? clearInterval(retry) : notify()), 30_000);
console.log(`[capet-local] passerelle http://127.0.0.1:8190/v1, données dans ${paths.base}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    clearInterval(retry);
    dispose();
    // The engine stops in the background (dispose): give it time to let go of the card.
    setTimeout(() => process.exit(0), 1500);
  });
}
