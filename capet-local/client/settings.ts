import { useSettings } from "@getpaseo/plugin/client";
import { useEffect, useRef } from "react";
import { localSettings, mergeSettings, type LocalSettings } from "../shared/settings";

/**
 * The saved settings, read again when `revision` (Status.settingsRevision) says they changed
 * outside Paseo's screens: the streamer switch, here or in T3 Code, is saved by the server, which
 * Paseo does not announce. A screen left on the old revision could not save anything any more.
 */
export function useSyncedSettings(revision: string | undefined) {
  const settings = useSettings(localSettings);
  const asked = useRef<string | null>(null);
  const shown = settings.status === "ready" ? settings.revision : null;
  const { saving, reload } = settings;
  useEffect(() => {
    if (!revision || !shown || saving) return;
    if (revision === shown) {
      asked.current = null;
    } else if (asked.current !== revision) {
      // Once per revision: just after a save here, the status is the one that lags.
      asked.current = revision;
      void reload();
    }
  }, [revision, shown, saving, reload]);
  const latest = useRef(settings);
  latest.current = settings;
  /** Save a change; when the settings moved elsewhere in between, read them again and retry once. */
  const savePatch = async (patch: Partial<LocalSettings>): Promise<boolean> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const now = latest.current;
      if (now.status !== "ready") return false;
      if (await now.save(mergeSettings(now.values, patch), now.revision)) return true;
      await now.reload();
      await new Promise((done) => setTimeout(done, 100)); // Let the new revision reach `latest`.
    }
    return false;
  };
  return { ...settings, savePatch };
}
