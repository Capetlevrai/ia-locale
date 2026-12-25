import type { StreamerMode } from "./settings";

/** Streamer mode as shown in Paseo and T3 Code (GET /capet/status, `streamer`). */
export interface StreamerStatus {
  mode: StreamerMode;
  /** "OBS", "Streamlabs" or null: what runs now. */
  app: string | null;
  /** What the mode asks for now. */
  wanted: boolean;
  /** What the loaded engine runs with, null when none is loaded. */
  applied: boolean | null;
  /** Engine ready, but loaded with the other choice. */
  pending: boolean;
  /** Reload asked for, waiting for the end of the answer. */
  queued: boolean;
}

/** auto follows the streaming program, on and off don't. */
export function streamerWanted(mode: StreamerMode, app: string | null): boolean {
  return mode === "auto" ? app !== null : mode === "on";
}

/** Mode to save when the switch is flipped: back to auto whenever auto gives the same result. */
export function toggledMode(mode: StreamerMode, app: string | null): StreamerMode {
  const next = !streamerWanted(mode, app);
  if (next === streamerWanted("auto", app)) return "auto";
  return next ? "on" : "off";
}

export function streamerStatus(
  mode: StreamerMode,
  app: string | null,
  applied: boolean | null,
  queued: boolean,
): StreamerStatus {
  const wanted = streamerWanted(mode, app);
  return { mode, app, wanted, applied, pending: applied !== null && applied !== wanted, queued };
}
