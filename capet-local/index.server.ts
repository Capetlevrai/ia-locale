import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  applyRpc,
  cancelDownloadRpc,
  deleteModelRpc,
  downloadModelRpc,
  installRuntimeRpc,
  statsRpc,
  statusRpc,
  stopRpc,
  StreamerCommandSchema,
  streamerRpc,
  type GpuInfo,
  type ModelTier,
  type Status,
  type StreamerCommand,
  type StreamerReply,
} from "./shared/rpc";
import { localSettings, LocalSettingsSchema, streamerModeOf, type Backend, type LocalSettings } from "./shared/settings";
import { streamerStatus, streamerWanted, toggledMode, type StreamerStatus } from "./shared/streamer";
import { findModel, isRocm, MCPS, MODELS, OMP_BASE_TOKENS, ORTARIA_RUNTIME, ROCM, RUNTIME, STRATA_RUNTIME, type CatalogModel, type HfFile, type RuntimeVariant } from "./server/catalog";
import { cancelJob, diskFree, diskSpaceProblem, hfUrl, isRunning, jobProgress, startJob } from "./server/download";
import { cancelMtpPatch, isMtpPatchRunning, mtpPatchProgress, probeMtpState, startMtpPatchJob } from "./server/mtp-graft";
import { isBasalt, mayRecommend, rankBasalt, servingModel, forgetBasaltFailures, withoutBasalt } from "./server/basalt";
import { BASALT_RUNTIME, basaltEligible, basaltRecommended } from "./server/basalt-catalog";
import { basaltExe, basaltRuntimeDownload, cancelBasaltInstall, installBasaltRuntime } from "./server/basalt-install";
import * as engine from "./server/engine";
import { callsInFlight, gatewayError, recentCalls, startGateway, stopGateway } from "./server/gateway";
import * as stats from "./server/stats";
import { detectGpu, detectStreamingApp, driverAtLeast, findOmp, hasNpx, lastStreamingApp, ompVersion, rocmCard } from "./server/hardware";
import { PAGE_CHECK } from "./server/page-check";
import { LOCAL_MODEL_ID, OMP_CLOUD_KEYS, OMP_CONFIG, writeOmpConfig } from "./server/omp";
import { GATEWAY_PORT, paths, PROVIDER_ID } from "./server/paths";
import {
  dropOlderStrata, findServerExe, installOrtariaRuntime, installRuntime, installStrataRuntime, olderStrataExe, ortariaRuntimeDownload, runtimeDownload, runtimeLabel,
  STRATA_JOB_KEY, strataRuntimeDownload,
} from "./server/runtime";
import { saveSettings } from "./server/settings-file";
import { latestRelease } from "./server/update";
import { VERSION } from "./shared/version";

/** Paseo only provides zod and @getpaseo/plugin* to plugins, so the client type comes from the SDK. */
type PaseoApi = PluginHandlerContext["paseo"];

const NO_GPU = "Aucune carte graphique détectée";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(localSettings);

  /** A Paseo client, from any RPC or hook (the plugin gets none at startup). */
  let paseoClient: PaseoApi | null = null;
  /** model|ctx last written to OMP's config. */
  let advertised: string | null = null;
  /** Re-probe owed to Paseo: at plugin start, or a config change before any client showed up. */
  let refreshPending = true;
  /**
   * The « IA locale » agent must exist in Paseo without anyone clicking Apply: a
   * fresh install driven only by agents or scripts never had it registered.
   */
  let providerRegistered = false;
  function rememberClient(paseo: PaseoApi): void {
    paseoClient = paseo;
    if (!providerRegistered) {
      providerRegistered = true;
      // Paseo probes the provider right away: OMP's config must exist first.
      void plan().then(syncAgentConfig).catch(() => {})
        .then(demoAgent)
        .then((files) => registerProvider(paseo, files))
        .then(() => refreshProvider(paseo))
        .catch(() => {
          providerRegistered = false; // e.g. OMP not installed yet: try again later
        });
      refreshPending = false;
    } else if (refreshPending) {
      refreshPending = false;
      void refreshProvider(paseo);
    }
  }

  /** Engine build for this card: the saved `backend` setting can force Vulkan. */
  async function runtimeVariant(card: GpuInfo): Promise<RuntimeVariant> {
    return RUNTIME.variantFor(card, (await readSettings()).values.backend);
  }

  /**
   * `wanted`: the engine for this card. `variant`: the one that will really serve. They
   * differ when ROCm is wanted but can't serve here (not installed yet, it does not see the
   * card, or it died since Paseo started): Vulkan takes over, with the reason.
   */
  async function engineVariant(card: GpuInfo, backend: Backend): Promise<{ variant: RuntimeVariant; wanted: RuntimeVariant; notice?: string }> {
    const wanted = RUNTIME.variantFor(card, backend);
    if (!isRocm(wanted)) return { variant: wanted, wanted };
    const exe = findServerExe(wanted);
    const vulkan = !!findServerExe("vulkan");
    if (!exe) {
      if (!vulkan) return { variant: wanted, wanted };
      return {
        variant: "vulkan",
        wanted,
        notice: "Le moteur ROCm d'AMD, plus rapide sur cette carte, n'est pas encore installé : Vulkan sert en attendant. Pour l'installer : « Moteur d'IA », plus haut dans IA locale.",
      };
    }
    if (engine.rocmFailed(exe)) {
      return {
        variant: "vulkan",
        wanted,
        notice: "Le moteur ROCm s'est arrêté ou n'a pas utilisé la carte sur cette machine : l'IA locale est revenue au moteur Vulkan. ROCm sera réessayé au prochain démarrage de Paseo.",
      };
    }
    if (!(await rocmCard(exe, card))) {
      return {
        variant: "vulkan",
        wanted,
        notice: "Le moteur ROCm ne voit pas cette carte, ou ne peut pas l'isoler du circuit graphique intégré (pilote AMD à mettre à jour ?) : l'IA locale utilise le moteur Vulkan.",
      };
    }
    return { variant: wanted, wanted };
  }

  function ortariaEligible(card: GpuInfo | null, ramGb: number): boolean {
    if (process.platform !== "win32" || process.arch !== "x64") return false;
    if (card?.vendor !== "nvidia") return false;
    if (Math.round(card.vramTotalMiB / 1024) < 24 || ramGb < 30) return false;
    // Matches the fatbin architectures: sm_86 (RTX 3090), sm_89 (RTX 4090), sm_120+ (RTX 5090 / Blackwell).
    const capOk = card.computeCap === 8.6 || card.computeCap === 8.9 || card.computeCap >= 12.0;
    // CUDA 13.x minor version compatibility requires R580+ driver branch.
    const driverOk = (card.driverMajor ?? 0) >= 580;
    return capOk && driverOk;
  }

  /** Strata's CUDA 13 engine: Windows x64, RTX 20 to 50 (its own architecture list), the driver its manifest asks for. */
  function strataEligible(card: GpuInfo | null, ramGb: number): boolean {
    if (process.platform !== "win32" || process.arch !== "x64" || card?.vendor !== "nvidia") return false;
    if (Math.round(card.vramTotalMiB / 1024) < 16 || ramGb < 30) return false;
    return [7.5, 8, 8.6, 8.9, 12].includes(card.computeCap) && driverAtLeast(card.driverVersion, STRATA_RUNTIME.minDriver);
  }
  const strataNeeds = (model: CatalogModel) =>
    `${model.label} demande Windows x64, une carte NVIDIA RTX d'au moins 16 Go (pilote ${STRATA_RUNTIME.minDriver} ou plus récent) et 32 Go de RAM.`;

  /** Unified model download (RPC + /capet/ admin): installs & verifies Ortaria runtime BEFORE fetching 45.7 GB GGUF. */
  async function startModelDownload(model: CatalogModel, part: "model" | "dflash" | "mtp" = "model"): Promise<{ ok: boolean; message?: string; files?: string[] }> {
    if (part === "mtp") {
      const res = startModelMtpPatch(model);
      return { ...res, files: res.ok ? [model.main.localName] : undefined };
    }
    const ramGb = Math.round(totalmem() / 1024 ** 3);
    if (model.minRamGb && ramGb < model.minRamGb) {
      return { ok: false, message: `${model.label} demande au moins 32 Go de RAM (${ramGb} Go détectés sur ce PC).` };
    }
    if (model.engine === "ortaria") {
      const card = await gpu();
      if (!ortariaEligible(card, ramGb)) {
        return { ok: false, message: `${model.label} demande Windows x64, une carte NVIDIA 24 Go et au moins 32 Go de RAM.` };
      }
    }
    if (model.engine === "strata" && !strataEligible(await gpu(), ramGb)) {
      return { ok: false, message: strataNeeds(model) };
    }
    if (isBasalt(model) && !basaltEligible(await gpu())) {
      return { ok: false, message: `${model.label} demande Windows x64, une carte NVIDIA RTX 50 (Blackwell) et un pilote 580 ou plus récent.` };
    }
    const whole = !!engine.wholeFile(model);
    const files = part === "dflash" ? (model.dflash ? [model.dflash] : []) : modelFiles(model).filter((f) => !whole || (f !== model.main && f !== model.ple));
    if (files.length === 0) return { ok: false, message: "Rien à télécharger" };
    dropReplaced(files);
    // A file the user keeps elsewhere (.path pointer) is used where it is. Everything written goes to our own folder.
    const wanted = files
      .filter((f) => engine.modelPath(f.localName) === engine.ownModelPath(f.localName))
      .map((f) => ({ url: hfUrl(f), dest: engine.ownModelPath(f.localName), size: f.size, sha256: f.sha256 }));
    const problem = diskSpaceProblem(wanted);
    if (problem) return { ok: false, message: problem };

    const launchModelJob = () => {
      void startJob(`${part}:${model.id}`, part === "dflash" ? `DFlash ${model.label}` : model.label, wanted, async () => {
        const gone = files.find((f) => !existsSync(engine.modelPath(f.localName)));
        if (gone) throw new Error(`${gone.localName}, rangé hors du dossier d'IA locale, a disparu pendant le téléchargement : relance-le.`);
      });
    };

    if (model.engine === "ortaria" && part === "model") {
      const card = await gpu();
      const variant = card ? await runtimeVariant(card) : ("cuda-12.4" as RuntimeVariant);
      if (!findServerExe(variant, model.runtimeTag, "ortaria")) {
        void installOrtariaRuntime()
          .then(() => {
            if (findServerExe(variant, model.runtimeTag, "ortaria")) launchModelJob();
          })
          .catch(() => {});
        return { ok: true, files: [ORTARIA_RUNTIME.asset, ...files.map((f) => f.localName)] };
      }
    }
    if (model.engine === "strata" && !findServerExe("cuda-13.5", model.runtimeTag, "strata")) {
      // The archives are small next to the weights: they come first, so a refused engine costs no long download.
      void installStrataRuntime().then(launchModelJob).catch(() => {});
      return { ok: true, files: [STRATA_RUNTIME.launcher.asset, STRATA_RUNTIME.engine.asset, ...files.map((f) => f.localName)] };
    }
    if (isBasalt(model) && !basaltExe()) {
      void installBasalt().then(launchModelJob, () => {});
      return { ok: true, files: [...BASALT_RUNTIME.archives.map((a) => a.name), ...files.map((f) => f.localName)] };
    }
    launchModelJob();
    return { ok: true, files: files.map((f) => f.localName) };
  }

  /** A repaired engine gets a new chance at once. */
  const installBasalt = () => installBasaltRuntime().then(forgetBasaltFailures);
  /** Why Basalt could not be installed, with what to install instead: a first install has nothing else. */
  const sayInstead = (model: CatalogModel, error: string, card: GpuInfo | null) =>
    error === "Annulé"
      ? error
      : `${error.replace(/[.\s]+$/, "")}. ${withoutBasalt(model, MODELS, card ? Math.round(card.vramTotalMiB / 1024) : 0, Math.round(totalmem() / 1024 ** 3))}`;

  /** `model`, or the llama.cpp one that replaces it when Basalt can't serve (basalt.ts). */
  async function serving(model: CatalogModel, values: LocalSettings): Promise<{ model: CatalogModel; notice?: string }> {
    if (!isBasalt(model)) return { model };
    const card = await gpu();
    const variant = card ? (await engineVariant(card, values.backend)).variant : null;
    const fits = (m: CatalogModel) => {
      try {
        return !!card && !!variant && !!compose(m, "", card, variant, values, "", lastStreamingApp());
      } catch {
        return false;
      }
    };
    return servingModel(model, { card, exe: basaltExe(), models: MODELS, ramGb: Math.round(totalmem() / 1024 ** 3), fits, usable: (m) => !!variant && modelInstalled(m) && !!findServerExe(variant, m.runtimeTag) });
  }

  /** A Basalt pack still chosen on a PC that can't run it (any more): it neither serves nor stays in the way. */
  const outOfReach = async (model: CatalogModel | null | undefined) => isBasalt(model) && !basaltEligible(await gpu());

  /** The engine for this card, and Vulkan with ROCm: it takes over when ROCm can't serve. */
  async function installEngines(card: GpuInfo): Promise<RuntimeVariant> {
    const { values } = await readSettings();
    const selected = findModel(values.modelId);
    if (selected?.engine === "ortaria") {
      await installOrtariaRuntime();
      return await runtimeVariant(card);
    }
    if (selected?.engine === "strata") {
      await installStrataRuntime();
      return await runtimeVariant(card);
    }
    if (isBasalt(selected) && basaltEligible(card)) {
      await installBasalt().catch((error) => {
        throw new Error(sayInstead(selected!, error instanceof Error ? error.message : String(error), card));
      });
      return await runtimeVariant(card);
    }
    const wanted = await runtimeVariant(card);
    if (isRocm(wanted) && !findServerExe("vulkan")) await installRuntime("vulkan");
    await installRuntime(wanted);
    // Vulkan was serving while ROCm downloaded: unload it, so the next call loads the engine
    // that is now installed instead of staying on Vulkan under a ROCm label.
    const loaded = engine.currentPlan();
    if (loaded && engine.isReady() && loaded.variant !== (await engineVariant(card, values.backend)).variant) await engine.stop();
    return wanted;
  }
  // Short enough for the sidebar's live VRAM meter, which polls the status.
  let gpuCache: { at: number; gpu: GpuInfo | null } | null = null;
  async function gpu(): Promise<GpuInfo | null> {
    if (!gpuCache || Date.now() - gpuCache.at > 2_000) gpuCache = { at: Date.now(), gpu: await detectGpu() };
    return gpuCache.gpu;
  }

  let ompCache: { command: string[] | null; version: string | null } | null = null;
  async function omp() {
    if (!ompCache?.command) {
      const command = await findOmp();
      ompCache = { command, version: command ? await ompVersion(command) : null };
    }
    return ompCache;
  }

  let npx: boolean | null = null;

  async function readSettings(): Promise<{ values: LocalSettings; revision: string }> {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`Réglages invalides : ${state.error}`);
    return { values: state.values, revision: state.revision };
  }

  function modelFiles(model: CatalogModel): HfFile[] {
    return [model.main, model.ple, model.mmproj, model.lora, model.dflash?.defaultOn ? model.dflash : undefined, model.strata?.draft, model.strata?.tokenizer]
      .filter((file): file is HfFile => !!file);
  }

  /** Ortaria v1 users already have the 45.7 GB GGUF without the optional v2 vision projector:
   *  keep the model runnable in text-only mode until they download the vision file. */
  function requiredModelFiles(model: CatalogModel): HfFile[] {
    return [model.main, model.ple, model.engine === "ortaria" ? undefined : model.mmproj, model.lora, model.dflash?.defaultOn ? model.dflash : undefined, model.strata?.draft, model.strata?.tokenizer]
      .filter((file): file is HfFile => !!file);
  }

  function modelInstalled(model: CatalogModel): boolean {
    const whole = !!engine.wholeFile(model);
    return requiredModelFiles(model).filter((file) => !whole || (file !== model.main && file !== model.ple)).every((file) => existsSync(engine.modelPath(file.localName)));
  }

  /**
   * Files that go when `model` is deleted:
   * - A LoRA-only variant (e.g. Mac 24 Go uncensored) shares `main` + `ple` with the base
   *   model: deleting it removes only its LoRA file (102 Mo), leaving the base weights intact.
   * - Otherwise: its weights, its DFlash draft, and its vision projector / Engram table
   *   unless another downloaded model still uses them.
   */
  function filesToDelete(model: CatalogModel): string[] {
    if (model.lora) return engine.ownModelFiles(model.lora.localName);
    const names = [model.main.localName, ...(model.wholeName ? [model.wholeName] : [])];
    const otherActive = (other: CatalogModel) =>
      other.main.localName !== model.main.localName &&
      (!!engine.wholeFile(other) ||
        existsSync(engine.modelPath(other.main.localName)) ||
        existsSync(`${engine.ownModelPath(other.main.localName)}.part`) ||
        isRunning(`model:${other.id}`));
    const draft = model.dflash?.localName;
    if (draft && !MODELS.some((other) => other.dflash?.localName === draft && otherActive(other))) names.push(draft);
    const engram = model.ple?.localName;
    const engramStillNeeded = !!engram && MODELS.some((other) => other.ple?.localName === engram && otherActive(other));
    if (engram && !engramStillNeeded) names.push(engram);
    const projector = model.mmproj?.localName;
    const stillNeeded = !!projector && MODELS.some((other) => other.mmproj?.localName === projector && otherActive(other));
    if (projector && !stillNeeded) names.push(projector);
    for (const own of [model.strata?.draft.localName, model.strata?.tokenizer.localName]) {
      const shared = MODELS.some((other) => [other.strata?.draft.localName, other.strata?.tokenizer.localName].includes(own) && otherActive(other));
      if (own && !shared) names.push(own);
    }
    return names.flatMap((name) => engine.ownModelFiles(name));
  }

  function startModelMtpPatch(model: CatalogModel): { ok: boolean; message?: string } {
    const patch = model.main.mtpPatch;
    if (!patch) return { ok: false, message: "Aucune mise à jour MTP disponible pour ce modèle." };
    const dest = engine.modelPath(model.main.localName);
    if (!existsSync(dest)) return { ok: false, message: `${model.label} n'est pas téléchargé.` };
    // A .path pointer leads to the user's own file: never rewrite it.
    if (!engine.ownModelFiles(model.main.localName).includes(dest)) {
      return { ok: false, message: `${model.label} est rangé hors du dossier d'IA locale : mets ce fichier à jour toi-même.` };
    }
    const free = diskFree(paths.models);
    const needed = patch.patchBytes + 512 * 1024 * 1024;
    if (free !== null && free < needed) {
      return {
        ok: false,
        message: `Pas assez de place pour le patch MTP (${(needed / 1024 ** 3).toFixed(1).replace(".", ",")} Go temporaires requis).`,
      };
    }
    void startMtpPatchJob(`mtp:${model.id}`, `Patch MTP · ${model.label}`, model.main, dest, async () => {
      if (engine.currentPlan()?.model.main.localName === model.main.localName) {
        await engine.stop();
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    });
    return { ok: true };
  }

  /**
   * Before a download: delete the copies kept under the earlier names of files their maker
   * replaced (HfFile.replaces). No entry loads them any more, and the new file, as large as
   * the old one, would often not fit next to it. Never a name another entry still uses.
   */
  function dropReplaced(files: HfFile[]): void {
    const inUse = new Set(MODELS.flatMap((m) => [m.main, m.ple, m.mmproj, m.dflash]).map((f) => f?.localName));
    for (const name of files.flatMap((f) => f.replaces ?? [])) {
      if (inUse.has(name)) continue;
      for (const file of engine.ownModelFiles(name)) {
        try {
          rmSync(file, { force: true });
        } catch {
          // Only disk space: Windows locks a file an engine of the previous version still maps.
        }
      }
    }
  }

  /**
   * Demo agent (files only)? As the loaded engine was started, else as the mode asks now: with
   * the streamer mode off, agents always keep their terminal, web and MCP tools.
   */
  async function demoAgent(): Promise<boolean> {
    if (engine.isReady()) return !!engine.currentPlan()?.streamerFiles;
    const { values } = await readSettings();
    return values.streamerFiles && streamerWanted(streamerModeOf(values), lastStreamingApp());
  }

  function enabledMcps(values: LocalSettings, demoFiles: boolean) {
    if (demoFiles) return [];
    return MCPS.filter((m) => values.mcp[m.id] ?? m.enabledByDefault);
  }

  /** Settings a plan was made with and that are saved nowhere: its reload after a crash needs them. */
  const testOverrides = new WeakMap<engine.EnginePlan, Partial<LocalSettings>>();

  /** The plan of `model` with these settings. Throws when their VRAM budget can't hold it. */
  function compose(model: CatalogModel, exe: string, card: GpuInfo, variant: RuntimeVariant, values: LocalSettings, revision: string, streamingApp: string | null): engine.EnginePlan {
    const next = engine.makePlan(model, exe, variant, values, revision, card, streamingApp);
    if (next.budgetMiB !== null) {
      const min = engine.minBudgetMiB(model, engine.visionOnGpu(next), next.speculative === "dflash");
      if (next.budgetMiB < min) {
        throw new Error(
          `${model.label} ne tient pas dans ${values.vramBudgetGb} Go : il faut au moins ${Math.ceil(min / 1024)} Go` +
            (engine.visionOnGpu(next) ? " (ou désactive la vision)." : "."),
        );
      }
    }
    return next;
  }

  /**
   * `overrides` lets the test API try other settings without touching the saved ones.
   * `modelId` is the model an agent asked for, when it is not the one saved in the settings.
   */
  async function plan(overrides: Partial<LocalSettings> = {}, modelId?: string): Promise<engine.EnginePlan> {
    const saved = await readSettings();
    const values = { ...saved.values, ...overrides, ...(modelId ? { modelId } : {}) };
    // A script that still sends the old switch.
    if (overrides.streamer !== undefined && overrides.streamerMode === undefined) values.streamerMode = null;
    const revision = Object.keys(overrides).length > 0 ? `${saved.revision}+test` : saved.revision;
    const chosen = findModel(values.modelId);
    if (!chosen) throw new Error("Aucun modèle choisi");
    if (!modelInstalled(chosen) && !(await outOfReach(chosen))) throw new Error(`${chosen.label} n'est pas téléchargé`);
    const { model, notice: replaced } = await serving(chosen, values);
    const ramGb = Math.round(totalmem() / 1024 ** 3);
    if (model.minRamGb && ramGb < model.minRamGb) {
      throw new Error(`${model.label} demande au moins 32 Go de RAM (${ramGb} Go détectés sur ce PC).`);
    }
    const card = await gpu();
    if (!card) throw new Error(NO_GPU);
    // Again at each load: the card or its driver may have changed since the download.
    if (model.engine === "strata" && !strataEligible(card, ramGb)) throw new Error(strataNeeds(model));
    const { variant, notice } = await engineVariant(card, values.backend);
    const exe = findServerExe(variant, model.runtimeTag, model.engine) ?? (model.engine === "strata" ? olderStrataExe() : null);
    if (model.engine === "strata") dropOlderStrata();
    if (!exe) {
      throw new Error(
        model.engine === "ortaria"
          ? `Ce modèle demande le moteur Ortaria ds4-server dans ${paths.runtime}\\${model.runtimeTag ?? ORTARIA_RUNTIME.dirName} (ou CAPET_ORTARIA_BIN).`
          : model.engine === "strata"
            ? "Le moteur Strata n'est pas installé : relance le téléchargement du modèle dans IA locale."
          : model.runtimeTag
            ? `Ce modèle demande un moteur llama.cpp ${model.runtimeTag} dans ${paths.runtime}`
            : "Le moteur llama.cpp n'est pas installé",
      );
    }
    const next: engine.EnginePlan = {
      ...compose(model, exe, card, variant, values, revision, await detectStreamingApp()),
      notice: replaced ?? notice,
      ...(replaced ? { standsIn: true as const } : {}),
    };
    if (Object.keys(overrides).length > 0) testOverrides.set(next, overrides);
    await engine.keepFallback(next);
    return next;
  }

  /** Largest context announced for a model that was never loaded with the current settings. */
  const ESTIMATE_MAX_CTX = 131072;

  /** Context each model got the last time it was loaded with these settings (model|vision|accel|mode -> tokens). */
  const contextsFile = join(paths.base, "contexts.json");
  function readContexts(): Record<string, number> {
    try {
      return JSON.parse(readFileSync(contextsFile, "utf8")) as Record<string, number>;
    } catch {
      return {};
    }
  }
  function contextKey(p: engine.EnginePlan): string {
    return [
      p.model.id, engine.visionOnGpu(p) ? "vision" : "texte", p.speculative, p.ctx ?? "auto", p.budgetMiB ?? "libre",
      ...(p.streamerActive ? ["streamer"] : []),
      ...(p.glimmerReady ? ["glimmer"] : []),
    ].join("|");
  }

  /**
   * Context to announce for a model: measured if it is the loaded one, else what it got
   * last time with these settings, else an estimate (never above what the card can hold:
   * an agent that believes in more context than the engine has ends in an error).
   */
  function contextFor(p: engine.EnginePlan, card: GpuInfo | null): number {
    const loaded = engine.currentPlan();
    const live = engine.engineStatus();
    if (loaded && loaded.model.id === p.model.id && live.state === "ready" && live.ctx) return live.ctx;
    const remembered = readContexts()[contextKey(p)];
    if (remembered) return remembered;
    if (p.ctx !== null) return p.ctx;
    const budgetMiB = p.budgetMiB ?? (card ? card.vramTotalMiB - 2048 : null);
    const estimate = budgetMiB !== null ? engine.estimateCtx(p.model, budgetMiB, engine.visionOnGpu(p), p.speculative === "dflash") : 0;
    // Capped: the estimate ignores what else uses the card, and no model here is trained
    // beyond 262K. Announcing less than the engine gives only compacts a little early.
    return Math.min(p.streamerActive ? engine.STREAMING_MAX_AUTO_CTX : ESTIMATE_MAX_CTX, Math.max(engine.MIN_CTX, estimate || 32768));
  }

  /**
   * Tell OMP which model answers: `p` is the plan just applied or loaded. Agents see a
   * single model whose name is this one's (omp.ts, LOCAL_MODEL_ID), with the context the
   * engine gives it.
   */
  async function syncAgentConfig(p: engine.EnginePlan): Promise<void> {
    const { values } = await readSettings();
    const card = await gpu();
    const live = engine.engineStatus();
    if (live.state === "ready" && live.ctx && engine.currentPlan() === p) {
      const all = readContexts();
      if (all[contextKey(p)] !== live.ctx) {
        all[contextKey(p)] = live.ctx;
        try {
          writeFileSync(contextsFile, JSON.stringify(all, null, 2));
        } catch {
          // Only spares an estimate next time.
        }
      }
    }
    const ctx = contextFor(p, card);
    writeOmpConfig([{ model: p.model, ctx, temperature: p.temperature }], p.model.id, enabledMcps(values, p.streamerFiles), {
      local: values.localCompaction,
      percent: values.compactPercent,
    }, p.streamerFiles);
    // The agent's command line has its own tool list: it follows, without holding up the model.
    demoSynced = p.streamerFiles;
    if (paseoClient && providerRegistered) void registerProvider(paseoClient, p.streamerFiles).catch(() => {});
    // Paseo caches the provider's model list: re-probe when the model or its context
    // changes, so every agent's model picker shows the name of the model that answers.
    const exposed = `${p.model.id}|${ctx}`;
    if (exposed !== advertised) {
      advertised = exposed;
      // Not awaited: the model must not wait for the pickers.
      if (paseoClient) void refreshProvider(paseoClient);
      else refreshPending = true;
    }
    // Loaded, so the context is the real one: open agents must take it.
    if (engine.isReady() && engine.currentPlan() === p && exposed !== agentsOpenedWith) {
      agentsOpenedWith = exposed;
      if (paseoClient) void reopenIdleAgents(paseoClient);
    }
  }

  /** Model and context the open agents were last reopened for. */
  let agentsOpenedWith: string | null = null;

  /**
   * An agent reads its model's settings (context size, thinking levels) when its session
   * opens. After another model is loaded, an agent still open would keep the old context:
   * larger than the new model's, a long conversation ends in an engine error. Reopen the
   * local agents used since the plugin started, when they are idle (a reload interrupts a
   * running turn); a busy one keeps its settings until the next change. Its conversation
   * is kept. Older Paseo versions have no reload: nothing happens there.
   *
   * Paseo stops an agent's process by itself after an idle hour (status "closed") and starts
   * it again, with the current settings, when needed. Reloading a closed agent would start
   * that process for nothing (~0.6 GB each), and reloading an archived one would unarchive it.
   */
  async function reopenIdleAgents(paseo: PaseoApi): Promise<void> {
    for (const { agentId, current } of stats.agentStats()) {
      if (current) continue;
      try {
        const handle = paseo.agents.ref(agentId);
        const agent = (await handle.refresh())?.agent;
        if (!agent || agent.archivedAt || agent.pendingPermissions.length > 0) continue;
        if (agent.status !== "idle" && agent.status !== "error") continue;
        await (handle as { reload?: () => Promise<unknown> }).reload?.();
      } catch (error) {
        // Deleted or archived since: nothing to reopen.
        console.error(`[capet-local] agent ${agentId} not reopened`, error);
      }
    }
  }

  // Only the process that bound the gateway port owns the shared engine PID.
  let orphanCleanup: Promise<void> | null = null;
  let paused = false;

  function assertActive(): void {
    if (paused) throw new Error("IA locale en pause (GPU libéré). Cliquez sur Reprendre pour réactiver.");
  }

  function engineSnapshot(): Status["engine"] {
    return { ...engine.engineStatus(), paused };
  }

  async function engineOwned(): Promise<void> {
    if (!orphanCleanup) throw new Error(gatewayError() ?? "La passerelle IA locale démarre");
    await orphanCleanup;
  }

  /** Counts the explicit stops: a load being prepared or retried meanwhile gives up. */
  let stops = 0;
  /** Counts the loads started: a reload being prepared after a crash gives way to a newer choice. */
  let loads = 0;
  const CANCELED = "Chargement annulé : le modèle a été arrêté.";

  /** Stop asked for by the user or by Paseo closing the plugin: also gives up the loads in progress or waiting. */
  async function stopEngine(): Promise<void> {
    stops++;
    allowStrata();
    dropReload();
    engine.cancelPendingStart();
    await engine.stop();
  }

  /** A second death of Strata's engine this soon after the first one: loading again does not help. */
  const STRATA_RELOAD_MS = 10 * 60_000;
  let strataLostAt = -Infinity;
  /** Why Strata is not loaded for an agent any more, until the user stops it or applies again. */
  let strataBlocked: string | null = null;
  function allowStrata(): void {
    strataLostAt = -Infinity;
    strataBlocked = null;
  }
  engine.onStrataLost((of) => {
    const again = Date.now() - strataLostAt < STRATA_RELOAD_MS;
    strataLostAt = Date.now();
    const before = stops;
    const asked = loads;
    // Another load was waiting for the end of the answer: it is the one the user wants.
    const waiting = reload?.of === of && !reload.streamerOnly ? reload : null;
    if (waiting) {
      reload = null;
      void waiting.replan()
        .then(async (next) => {
          await engineOwned();
          if (loads !== asked || stops !== before) return waiting.settled?.();
          runLoad(next, waiting);
        })
        .catch((error: unknown) => {
          if (loads === asked && stops === before) engine.engineStatus().error = error instanceof Error ? error.message : String(error);
          waiting.settled?.();
        });
      return;
    }
    if (again) {
      strataBlocked = `${engine.engineStatus().error}. Il s'est arrêté deux fois de suite : ferme quelques applications, puis relance le modèle avec « Appliquer ».`;
      engine.engineStatus().error = strataBlocked;
      return;
    }
    // Loaded once more, with the RAM and the VRAM free now.
    const overrides = testOverrides.get(of);
    const replan = () => plan(overrides, of.model.id);
    let expected = asked;
    const recover = async () => {
      const next = await replan();
      await engineOwned();
      // A newer choice wins. The same load, already asked for by an agent, is joined.
      if (loads !== asked && engine.planInUse(next) === next) return;
      const load = startNow(next, replan, before);
      expected = loads;
      const served = await load;
      // A test run stays out of the agents' config here too.
      if (!overrides) await syncAgentConfig(served);
    };
    void recover()
      .catch((error: unknown) => {
        // Stopped, or replaced by another load: nothing to hold back.
        if (stops !== before || loads !== expected || engine.engineStatus().state !== "error") return;
        strataBlocked = error instanceof Error ? error.message : String(error);
        engine.engineStatus().error = strataBlocked;
      });
  });

  /** Load `next`; when its engine dies while loading and another one takes over (ROCm -> Vulkan), load that one. */
  async function startOrFallBack(next: engine.EnginePlan, replan: () => Promise<engine.EnginePlan>, before: number): Promise<engine.EnginePlan> {
    await engineOwned();
    return startNow(next, replan, before);
  }

  /** Same, engineOwned() already awaited: the load starts before this returns its promise. `before`: `stops` when it was asked for. */
  async function startNow(next: engine.EnginePlan, replan: () => Promise<engine.EnginePlan>, before = stops): Promise<engine.EnginePlan> {
    assertActive();
    if (stops !== before) throw new Error(CANCELED);
    const inUse = engine.planInUse(next);
    if (inUse === next) loads++;
    else {
      // Same launch, asked for again: the latest request says whether its settings are saved.
      const overrides = testOverrides.get(next);
      if (overrides) testOverrides.set(inUse, overrides);
      else testOverrides.delete(inUse);
    }
    const mine = loads;
    // This load replaces the engine: whatever waited for that one is void.
    if (!engine.isServing(next)) dropReload();
    try {
      await engine.start(next);
      return next;
    } catch (error) {
      assertActive();
      // Basalt may have been refused because the card changed: look at it again.
      if (isBasalt(next.model)) gpuCache = null;
      const other = await replan().catch((why: Error) => {
        // Basalt failed and nothing here can replace it: say what to download.
        if (isBasalt(next.model)) engine.engineStatus().error = why.message;
        throw why;
      });
      assertActive();
      if (stops !== before || loads !== mine || (other.variant === next.variant && other.model.id === next.model.id)) throw error;
      if (isBasalt(next.model) && engine.engineStatus().state === "stopped") throw error;
      await engine.start(other);
      return other;
    }
  }

  async function ensureEngine(
    requested: string | null = null,
    idle: () => boolean = () => callsInFlight() === 0,
    gone: () => boolean = () => false,
    since = stops,
  ): Promise<string> {
    assertActive();
    await engine.checkStrata();
    // A reload that waited for a quiet moment is starting: this call goes to the new engine.
    if (reloading) await reloading;
    const name = requested?.trim();
    const id = !name || name === LOCAL_MODEL_ID ? (await readSettings()).values.modelId : name;
    if (!id) throw new Error("Aucun modèle choisi");
    const asked = findModel(id);
    if (!asked) throw new Error(`Modèle inconnu : ${id}`);
    if (!modelInstalled(asked) && !(await outOfReach(asked))) throw new Error(`${asked.label} n'est pas téléchargé`);
    const target = (await serving(asked, (await readSettings()).values)).model;
    if (engine.isReady() && engine.currentPlan()?.model.id === target.id) return target.id;

    // Stopped since this call arrived, while it waited for its turn.
    if (stops !== since) throw new Error(CANCELED);
    if (target.engine === "strata" && strataBlocked) throw new Error(strataBlocked);

    // Validate before engine.start replaces the current model. Keep the target across backend retries.
    const replan = () => plan({}, asked.id);
    let next = await replan();
    while (!idle() && !gone()) {
      while (!idle() && !gone()) await new Promise((resolve) => setTimeout(resolve, 100));
      if (reloading) await reloading;
      // The answer may have lasted minutes: OBS or the settings can have changed since.
      if (!gone()) next = await replan();
    }
    if (gone()) return target.id;
    const served = await startOrFallBack(next, replan, since);
    await syncAgentConfig(served);
    return served.model.id;
  }

  /** The "IA locale" entry of Paseo's agents.providers (also written by install.ps1). */
  async function providerEntry(demoFiles: boolean): Promise<Record<string, unknown>> {
    const ompInfo = await omp();
    if (!ompInfo.command) throw new Error("Oh My Pi (omp) n'est pas installé");
    return {
      extends: "omp",
      label: "IA locale",
      description: "Oh My Pi sur un modèle qui tourne sur ta carte graphique (Capet Local).",
      command: [
        ...ompInfo.command,
        "--no-lsp",
        "--no-extensions",
        ...(demoFiles
          ? [...(existsSync(PAGE_CHECK) ? ["--extension", PAGE_CHECK] : []), "--tools", "read,edit,write", "--no-skills", "--system-prompt",
              "Tu es un agent de programmation local. Réponds brièvement dans la langue de la demande. Respecte les instructions du projet. Utilise read avant de modifier un fichier existant, edit pour une modification et write pour créer un fichier. Préserve les changements de l’utilisateur et ne modifie que les fichiers demandés. Vérifie le résultat. Crée les fichiers dans le dossier de travail, avec un chemin relatif. Pour un jeu ou une page : un seul fichier HTML autonome, un code simple avec une instruction par ligne, tout l’état initialisé avant l’affichage, une seule boucle requestAnimationFrame, un bouton pour démarrer, un début facile, un style moderne et coloré, et tout visible sans défiler."]
          : ["--tools", "read,bash,edit,write,grep,glob,web_search,ask"]),
        "--config",
        OMP_CONFIG,
      ],
      env: {
        PI_CODING_AGENT_DIR: paths.omp,
        OMP_SKIP_SETUP: "1",
        OMP_PROFILE: "",
        ...Object.fromEntries(OMP_CLOUD_KEYS.map((key) => [key, ""])),
      },
      enabled: true,
    };
  }

  /** Tool list last asked for Paseo's entry, and the one agents' config was last synced to. */
  let wantedFiles = false;
  let demoSynced: boolean | null = null;
  let registering: Promise<void> = Promise.resolve();
  /** One at a time, each with the latest choice: the second caller finds the entry up to date. */
  function registerProvider(paseo: PaseoApi, demoFiles: boolean): Promise<void> {
    wantedFiles = demoFiles;
    const run = registering.then(() => writeProvider(paseo));
    registering = run.catch(() => {});
    return run;
  }

  async function writeProvider(paseo: PaseoApi): Promise<void> {
    // A patch makes Paseo probe every agent in every folder and answers only then: over a
    // minute with a dozen projects, during which the chosen model did not load.
    const { config } = await paseo.config.get();
    const entry = await providerEntry(wantedFiles);
    const saved = (config.providers as Record<string, Record<string, unknown>> | undefined)?.[PROVIDER_ID];
    if (saved && Object.entries(entry).every(([key, value]) => isDeepStrictEqual(saved[key], value))) return;
    await paseo.config.patch({ providers: { [PROVIDER_ID]: entry } });
  }

  /**
   * Effort levels as OMP sends them to the Qwen template.
   * Qwen4 drops "medium" (low / high / xhigh only), so "high" is capped at 8K to compensate
   * and avoid 16K turn-1 monologues and premature context compaction.
   */
  const REASONING_BUDGETS: Record<string, number> = { low: 4096, medium: 12288, high: 8192, xhigh: 32768, max: 24576 };

  async function reasoningBudget(effort: string | null): Promise<number | null> {
    const { values } = await readSettings();
    return values.reasoningLimit ? reasoningCap(effort, engine.currentPlan()?.model.reasoningEfforts) : null;
  }

  /** Also what the settings screen announces, level by level. */
  function reasoningCap(effort: string | null, allowed: string[] | null | undefined): number {
    const fallback = allowed && !allowed.includes("medium") && allowed.includes("high") ? "high" : "medium";
    // Models with a "medium" level (Muse, Swift) get more at "high" than at "medium".
    if ((effort ?? fallback) === "high" && allowed?.includes("medium")) return 16384;
    return REASONING_BUDGETS[effort ?? fallback] ?? REASONING_BUDGETS[fallback];
  }

  /**
   * Scripted tests (tools/bench.ps1). `apply` takes settings overrides that
   * are NOT saved, waits for the model, and returns what was measured.
   */
  async function admin(method: string, path: string, body: unknown): Promise<unknown> {
    if (method === "GET" && path === "status") return buildStatus();
    if (method === "GET" && path === "stats") return { agents: stats.agentStats() };
    if (method === "GET" && path === "calls") return { inFlight: callsInFlight(), recent: recentCalls() };
    // The installer registers the provider itself: no Paseo client exists before the app opens.
    if (method === "GET" && path === "provider") return { id: PROVIDER_ID, entry: await providerEntry(await demoAgent()) };
    if (method === "POST" && path === "download-model") {
      const { modelId, part = "model" } = body as { modelId?: string; part?: "model" | "dflash" | "mtp" };
      const model = findModel(modelId ?? null);
      if (!model) throw new Error(`Modèle inconnu : ${modelId}`);
      const res = await startModelDownload(model, part);
      if (!res.ok) throw new Error(res.message ?? "Téléchargement impossible");
      return { started: true, files: res.files ?? [] };
    }
    if (method === "POST" && path === "install-runtime") {
      const card = await gpu();
      if (!card) throw new Error(NO_GPU);
      const { values } = await readSettings();
      const selected = findModel(values.modelId);
      const variant = await installEngines(card);
      const isOrt = selected?.engine === "ortaria";
      const isStrata = selected?.engine === "strata";
      if (isBasalt(selected) && basaltEligible(card)) return { installed: !!basaltExe(), download: basaltRuntimeDownload() };
      return {
        installed: !!findServerExe(variant, selected?.runtimeTag, selected?.engine ?? "llama"),
        download: isOrt ? ortariaRuntimeDownload() : isStrata ? strataRuntimeDownload() : runtimeDownload(),
      };
    }
    if (method === "POST" && path === "streamer") {
      const command = StreamerCommandSchema.safeParse(body);
      if (command.success) return streamerCommand(command.data);
      return { ok: false, message: "Commande inconnue.", streamer: await streamerNow() } satisfies StreamerReply;
    }
    if (method === "POST" && path === "pause") {
      paused = true;
      await stopEngine();
      return engineSnapshot();
    }
    if (method === "POST" && path === "resume") {
      paused = false;
      return engineSnapshot();
    }
    if (method === "POST" && path === "stop") {
      await stopEngine();
      return engineSnapshot();
    }
    if (method === "POST" && path === "apply") {
      // .partial() still fills defaults for absent keys: keep only the keys sent.
      const sent = body && typeof body === "object" ? Object.keys(body) : [];
      const parsed = LocalSettingsSchema.partial().parse(body);
      const overrides = Object.fromEntries(Object.entries(parsed).filter(([key]) => sent.includes(key))) as Partial<LocalSettings>;
      paused = false;
      allowStrata();
      const before = stops;
      const replan = () => plan(overrides);
      const next = await replan();
      lastActivity = Date.now();
      // A test run must not leave its model/context in OMP's config: agents
      // created afterwards would start with the test's context window.
      const loaded = Object.keys(overrides).length === 0 ? syncAgentConfig : undefined;
      try {
        await new Promise<void>((settled, failed) => void loadWhenQuiet(next, { replan, loaded, settled }, before).catch(failed));
      } catch {
        // Status carries the error and log tail.
      }
      return engineSnapshot();
    }
    throw new Error(`Route inconnue : ${method} /capet/${path}`);
  }

  // --- streamer mode ------------------------------------------------------

  interface Load {
    /** Plan to load, made again once the engine is quiet: OBS or the settings can change meanwhile. */
    replan(): Promise<engine.EnginePlan>;
    /** Once the model is there. */
    loaded?(served: engine.EnginePlan): Promise<void>;
    /** Loaded, failed or given up. */
    settled?(): void;
    /** Asked for the streamer mode only: useless once it is flipped back. */
    streamerOnly?: boolean;
  }
  /**
   * The load asked for in place of the engine `of`. Void as soon as that engine stops or another
   * load replaces it, whoever did it: every load has its own plan object.
   */
  let reload: (Load & { of: engine.EnginePlan }) | null = null;
  /** The reload is being prepared (a fraction of a second): new calls wait for the new engine. */
  let reloading: Promise<string | null> | null = null;

  function reloadQueued(): boolean {
    return reload !== null && engine.isReady() && engine.currentPlan() === reload.of;
  }

  /** Its engine died by itself during the answer: what the user asked for still has to load. Strata: onStrataLost does it. */
  function reloadOwed(): boolean {
    if (reloadQueued()) return true;
    const of = engine.currentPlan();
    return reload !== null && !reload.streamerOnly && of === reload.of && of.model.engine !== "strata" && engine.engineStatus().state === "error";
  }

  /** Strata just died and is being cleared away: onStrataLost starts the waiting load. */
  function leftToStrata(): boolean {
    const of = engine.currentPlan();
    return reload !== null && reload.of === of && of.model.engine === "strata" && engine.engineStatus().state === "error";
  }

  function dropReload(): void {
    const dropped = reload;
    reload = null;
    dropped?.settled?.();
  }

  function runLoad(next: engine.EnginePlan, load: Load): void {
    lastActivity = Date.now();
    void startNow(next, load.replan)
      .then((served) => {
        lastActivity = Date.now();
        return load.loaded?.(served);
      })
      .catch(() => {}) // The status carries the error.
      .finally(() => load.settled?.());
  }

  /**
   * Every « Apply » goes through here: a load that really replaces the engine waits for the
   * answers in progress. Returns true when it does; throws when the load can't start.
   */
  async function loadWhenQuiet(next: engine.EnginePlan, load: Load, before: number): Promise<boolean> {
    await engineOwned();
    assertActive();
    if (stops !== before) throw new Error(CANCELED);
    // The latest choice wins over a load still waiting.
    dropReload();
    const of = engine.currentPlan();
    if (!of || !engine.isReady() || engine.isServing(next) || callsInFlight() === 0) {
      // Nothing awaited since the check: no call can start on the engine about to stop.
      runLoad(next, load);
      return false;
    }
    reload = { ...load, of };
    return true;
  }

  function streamerSnapshot(values: LocalSettings): StreamerStatus {
    const loaded = engine.isReady() ? engine.currentPlan() : null;
    const status = streamerStatus(streamerModeOf(values), lastStreamingApp(), loaded ? loaded.streamerActive : null, reloadQueued());
    // Another load waiting (another model…) is not this mode's business, unless it brings the change along.
    return { ...status, queued: status.queued && (status.pending || !!reload?.streamerOnly) };
  }

  async function streamerNow(): Promise<StreamerStatus> {
    const { values } = await readSettings().catch(() => ({ values: LocalSettingsSchema.parse({}) }));
    return streamerSnapshot(values);
  }

  /** Start the reload asked for unless an answer is being written. Resolves once it has started, with the reason if it can't. */
  function tryReload(): Promise<string | null> {
    return (reloading ??= startReload().finally(() => (reloading = null)));
  }

  async function startReload(): Promise<string | null> {
    const load = reload;
    if (!load || callsInFlight() > 0) return null;
    try {
      const next = await load.replan();
      await engineOwned();
      // Canceled or replaced meanwhile, or a call got in first: the next quiet moment tries again.
      if (reload !== load || callsInFlight() > 0) return null;
      if (!reloadOwed()) {
        if (!leftToStrata()) dropReload();
        return null;
      }
      reload = null;
      // Nothing awaited since the check above: no call can start on the engine about to stop.
      runLoad(next, load);
      return null;
    } catch (error) {
      if (reload === load) dropReload();
      return error instanceof Error ? error.message : String(error);
    }
  }

  /** Flipped back before the reload took place: nothing left to do. */
  function dropUselessReload(values: LocalSettings): void {
    if (reload?.streamerOnly && !streamerSnapshot(values).pending) dropReload();
  }

  async function runStreamerCommand(command: StreamerCommand): Promise<string | undefined> {
    if ("action" in command && command.action === "cancel") {
      dropReload();
      return;
    }
    if ("action" in command && command.action === "apply") {
      if (paused) throw new Error("IA locale en pause : le réglage servira au prochain lancement.");
      if (!engine.isReady()) {
        throw new Error(
          engine.engineStatus().state === "starting"
            ? "Un modèle est en cours de chargement : attends qu'il soit prêt."
            : "Aucun modèle chargé : le réglage servira au prochain lancement.",
        );
      }
      // A load already waiting takes the saved settings, this mode included.
      if (!reloadQueued()) {
        dropReload();
        const of = engine.currentPlan()!;
        // The loaded model, even when an agent asked for another one than the chosen one.
        reload = { of, replan: () => plan({}, of.model.id), loaded: syncAgentConfig, streamerOnly: true };
      }
      const problem = await tryReload();
      if (problem) throw new Error(problem);
      return reloadQueued() ? "Le modèle sera rechargé après la réponse en cours." : undefined;
    }
    const app = await detectStreamingApp();
    const { values } = await readSettings();
    const mode = "mode" in command ? command.mode : toggledMode(streamerModeOf(values), app);
    if (values.streamerMode !== mode) {
      await saveSettings(settings, { streamerMode: mode });
      settingsChanged(); // Paseo only announces the changes its own screens make.
    }
    dropUselessReload((await readSettings()).values);
  }

  /** One at a time: two quick clicks flip the mode twice. */
  let commands: Promise<unknown> = Promise.resolve();
  function streamerCommand(command: StreamerCommand): Promise<StreamerReply> {
    const run = commands.then(async (): Promise<StreamerReply> => {
      try {
        const message = await runStreamerCommand(command);
        return { ok: true, ...(message ? { message } : {}), streamer: await streamerNow() };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error), streamer: await streamerNow() };
      }
    });
    commands = run;
    return run;
  }

  // --- lifecycle ---------------------------------------------------------

  let lastActivity = Date.now();
  startGateway({
    onListening() {
      orphanCleanup = engine.killOrphan();
    },
    async listModels() {
      const live = engine.isReady() ? engine.currentPlan() : null;
      const installed = MODELS.filter(modelInstalled);
      const hideBasalt = installed.some(isBasalt) && !basaltEligible(await gpu());
      return installed.filter((model) => !hideBasalt || !isBasalt(model)).map((model) => ({
        id: model.id,
        label: model.label,
        contextWindow: live?.model.id === model.id
          ? contextFor(live, null)
          : model.denseOffloadCtx ?? model.moeCtx ?? 32768,
        vision: !!model.mmproj || isBasalt(model),
        reasoningEfforts: model.reasoningEfforts ?? null,
      }));
    },
    ensureEngine,
    stops: () => stops,
    streamerFiles: () => !!engine.currentPlan()?.streamerFiles,
    loadedModel: () => (engine.isReady() ? (engine.currentPlan()?.model.id ?? null) : null),
    onActivity: () => (lastActivity = Date.now()),
    onIdle() {
      if (!reloadOwed()) {
        if (!leftToStrata()) dropReload();
        return;
      }
      void tryReload().then((problem) => {
        if (problem) engine.engineStatus().notice = `Rechargement impossible : ${problem}`;
      });
    },
    admin,
    reasoningBudget,
    reasoningTags: () => engine.currentPlan()?.model.reasoningTags ?? null,
    engineKey: engine.engineKey,
    engine: () => engine.currentPlan()?.model.engine ?? "llama",
    vision: () => engine.engineStatus().vision,
    efforts: () => engine.currentPlan()?.model.reasoningEfforts ?? null,
    sampling: () => {
      const p = engine.currentPlan();
      if (!p) return null;
      const { topP, topK, minP } = p.model.sampling;
      return { temperature: p.temperature, top_p: topP, top_k: topK, min_p: minP };
    },
  });

  // First answer ready before the first status poll.
  lastStreamingApp();

  function settingsChanged(): void {
    if (reload) void readSettings().then(({ values }) => dropUselessReload(values)).catch(() => {});
    const state = engine.engineStatus().state;
    if (state === "ready" || state === "starting") return; // Apply will sync with the loaded model.
    void plan()
      .then(syncAgentConfig)
      .catch(() => {});
  }
  const stopWatchingSettings = settings.subscribe(settingsChanged);

  const idleTimer = setInterval(() => {
    void readSettings()
      .then(({ values }) => {
        if (values.idleMinutes > 0 && callsInFlight() === 0 && engine.isReady() && Date.now() - lastActivity > values.idleMinutes * 60_000) {
          void engine.stop();
        }
      })
      .catch(() => {});
  }, 60_000);

  server.before("agent.create", async ({ request }, { paseo }) => {
    rememberClient(paseo);
    if (request.config.provider !== PROVIDER_ID) return;
    // Load the model while OMP boots instead of on its first request.
    lastActivity = Date.now();
    if (engine.engineStatus().state === "stopped") void ensureEngine().catch(() => {});
    // Whatever model the composer remembered (an id from an older version): the one entry.
    request.config.model = `${PROVIDER_ID}/${LOCAL_MODEL_ID}`;
    const { values } = await readSettings();
    if (await demoAgent()) request.config.mcpServers = {};
    else if (!values.paseoTools && request.config.mcpServers) {
      const { paseo: _dropped, ...rest } = request.config.mcpServers;
      request.config.mcpServers = rest;
    }
    return request;
  });

  // Turn timing: prompt sent -> final answer, for the composer pill.
  server.on("agent.turn_started", ({ agent }) => {
    if (agent.provider === PROVIDER_ID) stats.turnStarted(agent.id, agent.workspaceId);
  });
  server.on("agent.turn_ended", ({ agent, outcome }) => {
    if (agent.provider === PROVIDER_ID) stats.turnEnded(agent.id, outcome.kind);
  });

  // --- RPC ---------------------------------------------------------------

  /**
   * Paseo caches each provider's probe result per folder and does not retry a
   * failure by itself, so a probe that ran before OMP's config existed keeps
   * showing "Erreur" (on mobile too). Re-probe once per plugin start, on the
   * first RPC that hands us a Paseo client (the stats pill polls every second).
   */
  async function refreshProvider(paseo: PaseoApi): Promise<void> {
    try {
      await paseo.providers.refresh({ providers: [PROVIDER_ID] });
    } catch (error) {
      console.error("[capet-local] provider refresh failed", error);
    }
  }

  /**
   * Thinking level of the conversations in use, for the composer's advice: read from Paseo, so
   * the pill follows the selector without waiting for the next message. Only an advice: any
   * failure leaves it out.
   */
  const efforts = new Map<string, string>();
  let chosenModel: CatalogModel | null = null;
  let effortsAt = 0;
  async function refreshEfforts(paseo: PaseoApi): Promise<void> {
    if (Date.now() - effortsAt < 2_000) return;
    effortsAt = Date.now();
    try {
      chosenModel = findModel((await readSettings()).values.modelId) ?? null;
      const recent = stats
        .agentStats()
        .map(({ agentId, current, last }) => ({ agentId, at: (current ?? last)?.startedAt ?? 0 }))
        .filter(({ at }) => Date.now() - at < 60 * 60_000)
        .sort((a, b) => b.at - a.at)
        .slice(0, 5);
      await Promise.all(
        recent.map(async ({ agentId }) => {
          const agent = (await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent;
          const effort = agent?.effectiveThinkingOptionId ?? agent?.thinkingOptionId;
          if (effort) efforts.set(agentId, effort);
          else efforts.delete(agentId);
        }),
      );
    } catch {
      // Settings unreadable or Paseo busy: try again on a later poll.
    }
  }

  server.handle(statsRpc, (_input, { paseo }) => {
    rememberClient(paseo);
    void refreshEfforts(paseo);
    const advised = (engine.currentPlan()?.model ?? chosenModel)?.adviseHighEffort === true;
    return {
      agents: stats.agentStats().map((entry) => {
        const effort = efforts.get(entry.agentId) ?? "";
        return { ...entry, weakEffort: advised && ["off", "minimal", "low", "medium"].includes(effort) ? effort : null };
      }),
    };
  });

  /** VRAM free for a model loaded now (the loaded one leaves first). Kept while a load moves the measure. */
  let loadableMiB: number | null = null;

  async function buildStatus(): Promise<Status> {
    const card = await gpu();
    const { values, revision } = await readSettings();
    const live = engine.engineStatus();
    if (live.state !== "starting") loadableMiB = card ? card.vramFreeMiB + (engine.isReady() ? (live.vramUsedMiB ?? 0) : 0) : null;
    // OBS opened or closed with no model loaded: the demo agent follows.
    if (values.streamerFiles && (live.state === "stopped" || live.state === "error")) {
      const files = await demoAgent();
      if (files !== demoSynced) {
        demoSynced = files;
        void plan().then(syncAgentConfig).catch(() => {});
      }
    }
    const { variant, wanted } = card ? await engineVariant(card, values.backend) : { variant: "cuda-12.4" as RuntimeVariant, wanted: "cuda-12.4" as RuntimeVariant };
    const ompInfo = await omp();
    npx ??= await hasNpx();
    // Cards report a bit under their advertised size (a "16 GB" RTX 5080 shows 15.9):
    // round to the nearest GB so tiers match what buyers know.
    const vramGb = card ? Math.round(card.vramTotalMiB / 1024) : 0;
    const ramGb = Math.round(totalmem() / 1024 ** 3);
    const ramOk = (m: CatalogModel) => !m.minRamGb || ramGb >= m.minRamGb;
    // Apple Silicon uses unified memory: moving MoE experts "to the CPU" frees nothing,
    // so a MoE model only fits when weights + projector + LoRA + ~2 GiB headroom fit in Metal VRAM.
    const appleUnifiedFits = (m: CatalogModel): boolean => {
      if (card?.vendor !== "apple" || !m.moe) return true;
      const gpuMain = Math.max(0, m.main.size - (m.embeddedPleBytes ?? 0));
      const neededMiB = Math.ceil((gpuMain + (m.mmproj?.size ?? 0) + (m.lora?.size ?? 0)) / (1024 * 1024)) + 2048;
      return card.vramTotalMiB >= neededMiB;
    };
    const basaltPick = basaltRecommended(card, ramGb);
    const visibleModels = rankBasalt(MODELS, basaltPick).filter((m) => {
      if (isBasalt(m) && !basaltEligible(card) && values.modelId !== m.id && !modelInstalled(m)) return false;
      if (m.appleOnly && card?.vendor !== "apple" && values.modelId !== m.id && !modelInstalled(m)) return false;
      // Ortaria Turbo is shown only on eligible Windows x64 NVIDIA >= 24 GB VRAM / >= 32 GB RAM PCs
      // (or if already selected/installed), so unsupported hardware never downloads 45.7 GB needlessly.
      if (m.engine === "ortaria" && !ortariaEligible(card, ramGb) && values.modelId !== m.id && !modelInstalled(m)) return false;
      if (m.engine === "strata" && !strataEligible(card, ramGb) && values.modelId !== m.id && !modelInstalled(m)) return false;
      return true;
    });
    const fitsRecommended = (m: CatalogModel) => vramGb >= m.recommendedVramGb && ramOk(m) && appleUnifiedFits(m);
    const recommendedModel = visibleModels.find((m) => mayRecommend(m, basaltPick) && fitsRecommended(m));
    const installedDrafts = new Set(MODELS.filter((m) => isBasalt(m) || m.dflash && existsSync(engine.modelPath(m.dflash.localName))));
    const dflash = (m: CatalogModel) => installedDrafts.has(m) &&
      (values.speculative === "dflash" || (values.speculative === "auto" && (isBasalt(m) || !!m.dflash?.defaultOn)));
    // VRAM maths: a projector on the CPU costs none.
    const vision = (m: CatalogModel) =>
      values.vision &&
      !values.visionOnCpu &&
      !m.forceVisionOnCpu &&
      !engine.autoVisionOnCpu(m, card?.vendor, variant, card?.vramTotalMiB ?? null) &&
      !!m.mmproj;

    const chosen = findModel(values.modelId);
    const replaced = isBasalt(chosen) && !basaltEligible(card);
    const selected = replaced ? await serving(chosen!, values).then((s) => s.model, () => undefined) : chosen;
    const budgetOptions: Status["budgetOptions"] = [];
    if (selected && card) {
      const min = Math.ceil(engine.minBudgetMiB(selected, vision(selected), dflash(selected)) / 1024);
      for (let gb = min; gb <= Math.floor(vramGb); gb++) {
        budgetOptions.push({ gb, estCtx: engine.estimateCtx(selected, gb * 1024, vision(selected), dflash(selected)) });
      }
    }

    /** Budget (whole GB) that gives a model a usable context on this card: see ModelStatus. */
    const comfortBudgetGb = (m: CatalogModel): number | null => {
      const withDflash = dflash(m);
      const minGb = Math.ceil(engine.minBudgetMiB(m, vision(m), withDflash) / 1024);
      for (let gb = minGb; gb <= vramGb; gb++) {
        if (engine.estimateCtx(m, gb * 1024, vision(m), withDflash) >= 32768) return gb;
      }
      return minGb <= vramGb ? minGb : null;
    };

    const plannedEngine = (m: CatalogModel) => card
      ? engine.plannedEngineName(engine.makePlan(m, "", variant, values, revision, card, lastStreamingApp()), card, loadableMiB)
      : engine.engineName(m, false);
    // Same engine as under the model's name: the one really running, else the one it would get.
    const selectedEngineName = selected && ((live.modelId === selected.id ? live.engineName : null) ?? plannedEngine(selected));

    const selectedTag = selected?.runtimeTag;
    const selectedEngine = selected?.engine ?? "llama";
    const runtimeInstalled = !!findServerExe(wanted, selectedTag, selectedEngine);
    const activeVariant = runtimeInstalled ? ((engine.isReady() ? engine.currentPlan()?.variant : null) ?? variant) : wanted;
    const activeTag = selectedTag;
    const activeEngine = selectedEngine;

    return {
      ...(replaced ? { standInId: selected?.id ?? null } : {}),
      gpu: card,
      runtime: {
        // Vulkan serving while ROCm is still to install: offer ROCm.
        installed: runtimeInstalled,
        // Installed: reflects the selected model's required engine cleanly.
        label: runtimeLabel(activeVariant, activeTag, activeEngine, !!selected && activeEngine === "llama" && selectedEngineName !== engine.engineName(selected, false)),
        sizeMb: activeEngine === "basalt" ? BASALT_RUNTIME.sizeMb : activeEngine === "ortaria" ? ORTARIA_RUNTIME.sizeMb : activeEngine === "strata" ? STRATA_RUNTIME.sizeMb : RUNTIME.downloadMb(wanted),
        download: activeEngine === "basalt" ? basaltRuntimeDownload() : activeEngine === "ortaria" ? ortariaRuntimeDownload() : activeEngine === "strata" ? strataRuntimeDownload() : runtimeDownload(),
        rocm: activeEngine !== "llama" ? null : ((family) => (family === null ? null : ROCM.isDefault(family) ? ("default" as const) : ("option" as const)))(card ? ROCM.familyFor(card) : null),
      },
      omp: { installed: !!ompInfo.command, version: ompInfo.version },
      node: npx,
      models: visibleModels.map((m) => {
        // Catalog order is quality order: recommend only the first model that fits comfortably.
        const hasRam = ramOk(m);
        const fitsUnified = appleUnifiedFits(m);
        const tier: ModelTier =
          !hasRam || !fitsUnified
            ? "too_big"
            : vramGb >= m.recommendedVramGb
              ? m === recommendedModel
                ? "recommended"
                : "compatible"
              : vramGb >= m.minVramGb
                ? "tight"
                : "too_big";
        const installed = modelInstalled(m);
        const mtpState = installed && m.main.mtpPatch ? probeMtpState(m.main, engine.modelPath(m.main.localName)) : "unknown";
        return {
          id: m.id,
          label: m.label,
          technical: m.technical,
          repo: m.main.repo,
          description: m.description,
          sizeBytes: modelFiles(m).reduce((sum, file) => sum + file.size, 0),
          tier,
          ramTooLow: !hasRam,
          engineName: plannedEngine(m),
          ownEngine: (m.engine ?? "llama") !== "llama",
          installed,
          deleteOnly: isBasalt(m) && !basaltEligible(card),
          download: (() => {
            const modelJob = jobProgress(`model:${m.id}`);
            if (modelJob?.state === "running") return modelJob;
            if (m.engine === "ortaria" || isBasalt(m)) {
              const rtJob = isBasalt(m) ? basaltRuntimeDownload() : ortariaRuntimeDownload();
              if (rtJob?.state === "error" && isBasalt(m)) return { ...rtJob, error: sayInstead(m, rtJob.error ?? "", card) };
              if (rtJob && (rtJob.state === "running" || rtJob.state === "error")) return rtJob;
            }
            if (m.engine === "strata") {
              const rtJob = strataRuntimeDownload();
              if (rtJob && (rtJob.state === "running" || rtJob.state === "error")) return rtJob;
            }
            return modelJob;
          })(),
          reasoningCaps: m.engine === "ortaria" ? null : (m.reasoningEfforts ?? []).map((effort) => ({ effort, tokens: reasoningCap(effort, m.reasoningEfforts) })),
          features: {
            mtp: engine.mtpWorks(m, card),
            dflash: !!m.dflash || isBasalt(m),
            dflashLabel: isBasalt(m) || m.dflash?.specType === "draft-dflash2" ? "DFlash-2" : "DFlash",
            vision: !!m.mmproj || isBasalt(m),
            forceVisionOnCpu: !!m.forceVisionOnCpu,
            visionInRam: isBasalt(m),
          },
          dflashActive: dflash(m),
          dflashInstalled: installedDrafts.has(m),
          dflashDownload: jobProgress(`dflash:${m.id}`),
          mtpUpdateBytes: mtpState === "old" && m.main.mtpPatch ? m.main.mtpPatch.patchBytes : null,
          mtpUpdate: mtpPatchProgress(`mtp:${m.id}`),
          minBudgetMiB: engine.minBudgetMiB(m, vision(m), dflash(m)),
          comfortBudgetGb: comfortBudgetGb(m),
          freesBytes: filesToDelete(m).reduce((sum, file) => sum + statSync(file).size, 0),
        };
      }),
      mcp: MCPS.map((m) => ({
        id: m.id,
        label: m.label,
        description: m.description,
        tokens: m.tokens,
        enabledByDefault: m.enabledByDefault,
        requires: m.requires,
        available: m.requires !== "npx" || npx === true,
      })),
      paused,
      engine: engineSnapshot(),
      streamer: streamerSnapshot(values),
      settingsRevision: revision,
      selectedModelId: values.modelId,
      budgetOptions,
      gatewayUrl: `http://127.0.0.1:${GATEWAY_PORT}/v1`,
      gatewayError: gatewayError(),
      callsInFlight: callsInFlight(),
      version: VERSION,
      update: await latestRelease(),
      agentBaseTokens: OMP_BASE_TOKENS,
      dataDir: paths.base,
      diskFreeBytes: diskFree(paths.models),
    };
  }

  server.handle(statusRpc, (_input, { paseo }) => {
    rememberClient(paseo);
    return buildStatus();
  });

  server.handle(downloadModelRpc, async ({ modelId, part }) => {
    const model = findModel(modelId);
    if (!model) return { ok: false, message: "Modèle inconnu" };
    const res = await startModelDownload(model, part);
    return { ok: res.ok, message: res.message };
  });

  server.handle(deleteModelRpc, async ({ modelId }) => {
    const model = findModel(modelId);
    if (!model) return { ok: false, message: "Modèle inconnu" };
    const { values } = await readSettings();
    const saved = findModel(values.modelId);
    const chosen = (await outOfReach(saved)) ? null : saved;
    // A LoRA-only entry only deletes its own LoRA file, so only block if that exact entry is active.
    // A base entry deletes `main`, so block if any active entry uses that same `main`.
    const conflicts = (other: CatalogModel | null | undefined) =>
      !!other && (model.lora ? other.id === model.id : other.main.localName === model.main.localName);
    if (conflicts(chosen)) return { ok: false, message: `${model.label} est le modèle choisi : choisis-en un autre avant de le supprimer.` };
    if (engine.engineStatus().state !== "stopped" && conflicts(engine.currentPlan()?.model)) {
      return { ok: false, message: `${model.label} est chargé sur la carte : arrête-le ou charge un autre modèle d'abord.` };
    }
    if (isRunning(`model:${model.id}`) || isMtpPatchRunning(`mtp:${model.id}`)) {
      return { ok: false, message: "Téléchargement en cours : annule-le d'abord." };
    }
    let freed = 0;
    try {
      for (const file of filesToDelete(model)) {
        const size = statSync(file).size;
        rmSync(file);
        freed += size;
      }
    } catch (error) {
      return { ok: false, message: `Suppression impossible : ${error instanceof Error ? error.message : String(error)}` };
    }
    return { ok: true, message: `${model.label} supprimé : ${(freed / 1024 ** 3).toFixed(1).replace(".", ",")} Go libérés. Tu peux le retélécharger quand tu veux.` };
  });

  server.handle(cancelDownloadRpc, ({ modelId }) => {
    cancelJob(`model:${modelId}`);
    cancelJob(`dflash:${modelId}`);
    cancelMtpPatch(`mtp:${modelId}`);
    if (findModel(modelId)?.engine === "ortaria") cancelJob("runtime-ortaria");
    if (findModel(modelId)?.engine === "strata") cancelJob(STRATA_JOB_KEY);
    if (isBasalt(findModel(modelId))) cancelBasaltInstall();
    return { ok: true };
  });

  server.handle(installRuntimeRpc, async () => {
    const card = await gpu();
    if (!card) return { ok: false, message: NO_GPU };
    void installEngines(card).catch(() => {});
    return { ok: true };
  });

  /** Plain-language "how much VRAM will this take" for the Apply button. */
  function vramPlanText(p: engine.EnginePlan, previousUsedMiB: number): string {
    const card = gpuCache?.gpu;
    if (!card) return "";
    const go = (mib: number) => `${(mib / 1024).toFixed(1).replace(".", ",")} Go`;
    const total = go(card.vramTotalMiB);
    if (p.budgetMiB !== null) return `Il utilisera au plus ${go(p.budgetMiB)} de VRAM sur les ${total} de ta carte.`;
    if (p.ctx !== null) return `Contexte fixe de ${p.ctx.toLocaleString("fr-FR")} tokens.`;
    // The model being replaced frees its memory first: count it as available.
    const available = card.vramFreeMiB + previousUsedMiB;
    if (p.streamerActive) return `Mode streamer : il laisse de la place pour ${p.streamingApp ?? "ton logiciel de stream"}, avec un contexte de 64 K au plus.`;
    return `Il prendra presque toute la VRAM disponible (≈ ${go(available - 1024)} sur ${total} ; le système et tes logiciels utilisent le reste), et le contexte s'adapte.`;
  }

  server.handle(applyRpc, async (_input, { paseo }) => {
    rememberClient(paseo);
    paused = false;
    allowStrata();
    const previousUsedMiB = engine.isReady() ? (engine.engineStatus().vramUsedMiB ?? 0) : 0;
    gpuCache = null; // fresh free-VRAM reading for the message
    const before = stops;
    let next: engine.EnginePlan;
    let unchanged: boolean;
    let waiting: boolean;
    try {
      next = await plan();
      await gpu();
      // During an answer, the agents keep the config of the model that is answering.
      if (engine.isServing(next) || !engine.isReady() || callsInFlight() === 0) {
        // OMP must find its config the moment Paseo probes the new provider;
        // the real context size replaces this estimate once the model is loaded.
        await syncAgentConfig(next);
        await registerProvider(paseo, next.streamerFiles);
        next = await plan(); // Registering can last a minute: OBS or the settings can have changed.
      }
      if (stops !== before) throw new Error(CANCELED);
      unchanged = engine.isServing(next);
      // Loading takes from seconds to minutes: answer now, the UI polls status.
      waiting = await loadWhenQuiet(next, {
        replan: () => plan(),
        loaded: (served) => syncAgentConfig(served).then(() => refreshProvider(paseo)),
      }, before);
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    if (waiting) return { ok: true, message: `${next.model.label} sera chargé après la réponse en cours.` };
    if (unchanged) return { ok: true, message: `${next.model.label} tourne déjà avec ces réglages.` };
    return {
      ok: true,
      message: `Chargement de ${next.model.label}. ${vramPlanText(next, previousUsedMiB)}`,
    };
  });

  server.handle(streamerRpc, (command, { paseo }) => {
    rememberClient(paseo);
    return streamerCommand(command);
  });

  server.handle(stopRpc, async () => {
    await stopEngine();
    return { ok: true };
  });

  return () => {
    clearInterval(idleTimer);
    stopWatchingSettings();
    stopGateway();
    paused = true; // A load still being prepared must not start an engine nobody will stop.
    void stopEngine();
  };
}
