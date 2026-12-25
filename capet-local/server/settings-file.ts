import type { PluginSettings } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { localSettings, LocalSettingsSchema, mergeSettings, type LocalSettings } from "../shared/settings";
import { PROVIDER_ID } from "./paths";

/**
 * Paseo lets a plugin's server read its settings, not write them: only its screens can (RPC
 * settings.local.write). The T3 Code button has no screen, so the file itself is written, as
 * the installer does. Paseo reads it again on every access and takes its hash as the revision:
 * nothing is cached there. Open screens learn about it through Status.settingsRevision.
 */
let file = join(paseoHome(), "plugin-settings", PROVIDER_ID, `${localSettings.id}.json`);

/** Same rule as Paseo (paseo-home.js). */
function paseoHome(): string {
  const raw = process.env.PASEO_HOME ?? "~/.paseo";
  return resolve(raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
}

/** Without Paseo (standalone/serve.ts), the settings live elsewhere. */
export function setSettingsFile(path: string): void {
  file = path;
}

const UNREACHABLE = "Réglage non enregistré : change-le dans la page IA locale.";
const ATTEMPTS = 4;

/** Save `patch` over the current settings. Throws when the file is not the one Paseo reads. */
export async function saveSettings(settings: PluginSettings<typeof LocalSettingsSchema>, patch: Partial<LocalSettings>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`Réglages invalides : ${state.error}`);
    const existed = existsSync(file);
    // Not what Paseo just read: a screen saved in between, or this is another file.
    if (isDeepStrictEqual(stored(existed), state.values)) {
      const next = mergeSettings(state.values, patch);
      try {
        const written = write(next);
        const saved = await settings.read();
        if (saved.status === "ready" && isDeepStrictEqual(saved.values, next)) return;
        // Paseo does not read this file: take it back. Only if it is still ours: a content saved
        // by Paseo right after stays, and the next attempt merges the patch into it.
        if (!existed && existsSync(file) && readFileSync(file, "utf8") === written) {
          rmSync(file, { force: true });
          throw new Error(UNREACHABLE);
        }
      } catch (error) {
        // Windows: the file is being read or replaced by Paseo right now.
        if (!["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    if (attempt === ATTEMPTS) throw new Error(UNREACHABLE);
    await new Promise((done) => setTimeout(done, 50 * attempt));
  }
}

function stored(exists: boolean): LocalSettings | null {
  try {
    const json = exists ? (JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as { values?: unknown }) : {};
    return LocalSettingsSchema.parse(json.values ?? {});
  } catch {
    return null;
  }
}

function write(values: LocalSettings): string {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const text = JSON.stringify({ version: localSettings.version, values });
  try {
    writeFileSync(temporary, text, { mode: 0o600 });
    renameSync(temporary, file);
    return text;
  } finally {
    rmSync(temporary, { force: true });
  }
}
