// Basalt: every decision that needs neither a process nor the network.
import { card, ENGINE_PORT, HOME } from "./helpers";
import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { LocalSettingsSchema } from "../shared/settings";
import * as basalt from "../server/basalt";
import { BASALT_RUNTIME, basaltEligible, basaltRecommended } from "../server/basalt-catalog";
import { basaltDiskProblem, isBasaltEntry, uvEnv } from "../server/basalt-install";
import { type CatalogModel, findModel, MODELS } from "../server/catalog";
import { estimateCtx, makePlan, minBudgetMiB } from "../server/engine";

const model = findModel("muse-glimmer-1.5-30b-basalt-16")!;
const settings = LocalSettingsSchema.parse({ modelId: model.id });

describe("éligibilité", () => {
  const cases: [string, Parameters<typeof card>[0], string, string, boolean][] = [
    ["RTX 50, pilote 580", { driverMajor: 580 }, "win32", "x64", true],
    ["pilote 579", { driverMajor: 579 }, "win32", "x64", false],
    ["pilote inconnu", { driverMajor: undefined }, "win32", "x64", false],
    ["RTX 4090 (cc 8.9)", { computeCap: 8.9 }, "win32", "x64", false],
    ["cc 12.1", { computeCap: 12.1 }, "win32", "x64", false],
    ["cc 13.0", { computeCap: 13 }, "win32", "x64", false],
    ["AMD", { vendor: "amd", index: -1, computeCap: 0, driverMajor: undefined }, "win32", "x64", false],
    ["Intel", { vendor: "intel", index: -1, computeCap: 0, driverMajor: undefined }, "win32", "x64", false],
    ["Linux x64", {}, "linux", "x64", false],
    ["Windows ARM", {}, "win32", "arm64", false],
    ["Mac", { vendor: "apple", index: -1, computeCap: 0 }, "darwin", "arm64", false],
  ];
  for (const [name, changes, platform, arch, wanted] of cases) {
    test(name, () => expect(basaltEligible(card(changes), platform, arch)).toBe(wanted));
  }
  test("aucune carte", () => expect(basaltEligible(null, "win32", "x64")).toBe(false));
});

describe("catalogue", () => {
  const packs = MODELS.filter(basalt.isBasalt);

  test("cinq paquets, en fin de liste, tous épinglés", () => {
    expect(packs.length).toBe(5);
    expect(MODELS.slice(-5)).toEqual(packs);
    for (const { main } of packs) {
      expect(main.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(main.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(main.size).toBeGreaterThan(10e9);
    }
    for (const a of BASALT_RUNTIME.archives) expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("ids et noms de fichiers uniques", () => {
    expect(new Set(MODELS.map((m) => m.id)).size).toBe(MODELS.length);
    const others = new Set(MODELS.filter((m) => !basalt.isBasalt(m)).map((m) => m.main.localName));
    expect(packs.some((m) => others.has(m.main.localName))).toBe(false);
  });

  test("conseillé sur Blackwell 16 Go avec assez de RAM, en option partout ailleurs", () => {
    const pick = (changes: Parameters<typeof card>[0], ramGb = 32) => basaltRecommended(card(changes), ramGb, basaltEligible(card(changes), "win32", "x64"));
    const best = "muse-glimmer-1.5-30b-basalt-16";
    for (const vramTotalMiB of [15900, 16303, 16376, 16384]) expect(pick({ vramTotalMiB })).toBe(best);
    expect(pick({}, 24)).toBe(best);
    expect(pick({}, 23)).toBeNull();
    for (const vramTotalMiB of [8151, 12227, 20470, 24463, 32607]) expect(pick({ vramTotalMiB })).toBeNull();
    expect(pick({ computeCap: 8.9 })).toBeNull();
    expect(pick({ driverMajor: 579 })).toBeNull();
    expect(basaltRecommended(null, 64)).toBeNull();
    // Not recommended: the catalogue as it is. Recommended: that pack alone moves to the front.
    expect(basalt.rankBasalt(MODELS, null)).toEqual(MODELS);
    expect(packs.some((m) => basalt.mayRecommend(m, null))).toBe(false);
    const ranked = basalt.rankBasalt(MODELS, best);
    expect(ranked[0].id).toBe(best);
    expect(ranked.slice(1)).toEqual(MODELS.filter((m) => m.id !== best));
    expect(packs.filter((m) => basalt.mayRecommend(m, best)).map((m) => m.id)).toEqual([best]);
    expect(MODELS.filter((m) => !basalt.isBasalt(m)).every((m) => basalt.mayRecommend(m, best))).toBe(true);
  });
});

describe("plan et arguments", () => {
  const args = (over: Partial<Parameters<typeof basalt.basaltArgs>[1]> = {}, plan = makePlan(model, "x", "cuda-13.5", settings, "r", card(), null)) =>
    basalt.basaltArgs(plan, { modelFile: "D:\\Mes modèles\\pack 3.basalt", keyFile: "k.txt", port: 8191, gpuIndex: 1, ctx: 65536, reserveMiB: 1024, dflash: true, ...over });

  test("ligne de commande", () => {
    expect(args()).toEqual([
      "serve", "--model", "D:\\Mes modèles\\pack 3.basalt", "--alias", model.id, "--host", "127.0.0.1", "--port", "8191",
      "--api-key-file", "k.txt", "--gpu", "1", "--kv", "int8", "--max-context", "65536", "--spec", "16", "--vision", "dynamic",
      "--vram-reserve-mib", "1024", "--health-loading", "503", "--fit-max-tokens", "--image-remote-only", "--no-grammar", "--totals-file", "none",
    ]);
  });

  test("vision et décodeur coupés dans les réglages", () => {
    const plan = makePlan(model, "x", "cuda-13.5", { ...settings, vision: false }, "r", card(), null);
    const line = args({ dflash: false }, plan).join(" ");
    expect(line).toContain("--spec 0 --vision off");
  });

  test("le mode streamer (réservé à la RTX 4090) ne s'applique pas", () => {
    expect(makePlan(model, "x", "cuda-13.5", { ...settings, streamer: true }, "r", card({ name: "NVIDIA GeForce RTX 4090", vramTotalMiB: 24564, computeCap: 8.9 }), null).streamer).toBe(false);
  });

  test("l'environnement ne laisse ni redirection de Python ni choix de carte", () => {
    const env = basalt.basaltEnv({ Path: "p", PYTHONPATH: "x", UV_INDEX_URL: "x", VIRTUAL_ENV: "x", cuda_visible_devices: "1", BASALT_KV: "x", UserProfile: "x" });
    expect(env).toEqual({ Path: "p", CUDA_DEVICE_ORDER: "PCI_BUS_ID", PYTHONNOUSERSITE: "1", PYTHONUTF8: "1", USERPROFILE: join(HOME, "logs", "basalt") });
  });

  test("uv reste dans le dossier du moteur", () => {
    const env = uvEnv("E", { UV_INDEX_URL: "x", PIP_INDEX_URL: "x" });
    expect(env.UV_INDEX_URL).toBe(undefined);
    expect(env.PIP_INDEX_URL).toBe(undefined);
    expect(env.UV_PYTHON_INSTALL_REGISTRY).toBe("0");
    expect(env.UV_PYTHON_INSTALL_BIN).toBe("0");
    for (const [name, value] of Object.entries(env)) {
      if (/_DIR$|_ENVIRONMENT$/.test(name)) expect(value!.startsWith("E"), name).toBe(true);
    }
  });

  test("l'estimation du contexte suit le budget", () => {
    expect(estimateCtx(model, minBudgetMiB(model, true, true), true, true)).toBeGreaterThan(32767);
    expect(estimateCtx(model, 8000, true, true)).toBe(0);
    expect(estimateCtx(model, 40000, true, true)).toBe(131072);
  });
});

describe("échelle d'essais", () => {
  const light = findModel("muse-glimmer-1.5-30b-basalt-16-obs")!;
  const big = findModel("muse-glimmer-1.5-30b-basalt-24")!;
  const steps = (m = model, over: Partial<Parameters<typeof basalt.basaltSteps>[1]> = {}) =>
    basalt
      .basaltSteps(m, { freeMiB: 15667, budgetMiB: null, ctx: null, streaming: false, dflash: true, ...over })
      .map((s) => `${s.ctx / 1024}K/${s.reserveMiB}${s.dflash ? "" : " sans DFlash"}`);

  test("16 Go, 15,3 Gio libres : ce qui a chargé sur la carte, dans l'ordre", () => {
    expect(steps()).toEqual(["64K/300", "48K/300", "32K/300", "64K/1024 sans DFlash"]);
    expect(steps(light)).toEqual(["128K/1024", "64K/1024", "48K/300", "32K/300", "64K/1024 sans DFlash"]);
  });

  test("16 Go : 48K puis 32K avec DFlash toujours essayés, quelle que soit la VRAM libre", () => {
    // Down to 14550: 14861 is what the real card had when 48K/300 loaded.
    for (const pack of [model, light]) {
      for (let freeMiB = 14550; freeMiB <= 16303; freeMiB += 25) {
        const tries = steps(pack, { freeMiB });
        expect(tries.slice(-3), `${pack.id} ${freeMiB}`).toEqual(["48K/300", "32K/300", "64K/1024 sans DFlash"]);
        expect(tries.length, `${pack.id} ${freeMiB}`).toBeLessThan(6);
      }
    }
  });

  test("OBS : une réserve plus grande, rien de plus", () => {
    expect(steps(model, { streaming: true })).toEqual(["32K/2560 sans DFlash"]);
    expect(steps(big, { freeMiB: 23000, streaming: true })).toEqual(["64K/2560", "32K/2560 sans DFlash"]);
  });

  test("part de la VRAM libre, pas de la taille de la carte", () => {
    expect(steps(model, { freeMiB: 23000 })[0]).toBe("128K/1024");
    expect(steps(big, { freeMiB: 23000 })).toEqual(["128K/1024", "64K/1024", "48K/300", "32K/300", "64K/1024 sans DFlash"]);
    // Almost nothing free: one try, the lightest, and the engine decides.
    expect(steps(model, { freeMiB: 5000 })).toEqual(["64K/1024 sans DFlash"]);
    expect(steps(model, { freeMiB: null }).length).toBe(5);
  });

  test("réglages : contexte à la main, budget, DFlash coupé", () => {
    expect(steps(model, { ctx: 16384 })).toEqual(["16K/1024", "16K/300", "16K/1024 sans DFlash"]);
    expect(steps(big, { ctx: 262144, freeMiB: 30000 })).toEqual(["256K/1024", "128K/1024", "48K/300", "32K/300", "64K/1024 sans DFlash"]);
    expect(steps(model, { ctx: 262144, freeMiB: null })).toEqual(["256K/1024", "128K/1024", "48K/300", "32K/300", "64K/1024 sans DFlash"]);
    expect(steps(light, { budgetMiB: 14600 })[0]).toBe("128K/1067");
    expect(steps(model, { dflash: false })).toEqual(["128K/1024 sans DFlash", "64K/1024 sans DFlash", "64K/300 sans DFlash", "48K/300 sans DFlash", "32K/300 sans DFlash"]);
  });

  test("message : ce qui a changé, rien quand tout va bien", () => {
    const plan = { model, speculative: "dflash", ctx: null } as const;
    expect(basalt.stepNotice(plan, { ctx: 65536, reserveMiB: 300, dflash: true }, null)).toBeNull();
    expect(basalt.stepNotice(plan, { ctx: 32768, reserveMiB: 512, dflash: true }, null)).toBe("Mémoire de la carte juste : contexte de 32K.");
    expect(basalt.stepNotice(plan, { ctx: 32768, reserveMiB: 2560, dflash: false }, "OBS")).toMatch(/^OBS détecté : 2,5 Gio.*DFlash-2 est coupé.*contexte de 32K\.$/);
  });
});

describe("pannes", () => {
  // Word for word what the engine printed on an RTX 5080 Laptop; its launcher ended with 1.
  const refusal = "muse did not load: --max-context 131072 needs 3121 MiB, 1983 MiB available; lower --max-context";

  test("refus de contexte reconnu à son texte, quel que soit le code", () => {
    expect(basalt.basaltFailure(refusal, 1)).toBe("context");
    expect(basalt.basaltFailure("", 78)).toBe("context");
  });

  test("autres causes", () => {
    expect(basalt.basaltFailure("error: cuBLAS 13 did not load", 1)).toBe("cublas");
    expect(basalt.basaltFailure("", 3221225781)).toBe("cublas");
    expect(basalt.basaltFailure("ModuleNotFoundError: No module named 'jinja2'", 1)).toBe("python");
    expect(basalt.basaltFailure("CUDA error: out of memory", 1)).toBe("memory");
    expect(basalt.basaltFailure("", null, "Basalt met trop de temps à charger le modèle")).toBe("timeout");
    expect(basalt.basaltFailure("", 1)).toBe("crash");
  });
});

describe("modèle de remplacement", () => {
  beforeEach(basalt.forgetBasaltFailures);
  const ask = (over: Partial<Parameters<typeof basalt.servingModel>[1]> = {}) =>
    basalt.servingModel(model, { card: card(), exe: "basalt.exe", models: MODELS, usable: () => true, ramGb: 32, eligible: true, ...over });

  test("Basalt sert tant qu'il le peut ; un autre modèle n'est jamais touché", () => {
    expect(ask()).toEqual({ model });
    const other = findModel("muse-glimmer-1.5-30b-16")!;
    basalt.noteBasaltFailure(model.id, "driver");
    expect(basalt.servingModel(other, { card: null, exe: null, models: [], usable: () => false, ramGb: 32 })).toEqual({ model: other });
  });

  test("panne retenue : llama.cpp prend le relais, avec le motif", () => {
    basalt.noteBasaltFailure(model.id, "context");
    const served = ask();
    expect(served.model.id).toBe("muse-glimmer-1.5-30b-16");
    expect(served.notice).toMatch(/mémoire libre.*llama\.cpp.*prochain démarrage de Paseo/);
  });

  test("24 Go : la version 24 Go d'abord", () => {
    basalt.noteBasaltFailure(model.id, "crash");
    expect(ask({ card: card({ vramTotalMiB: 24463 }) }).model.id).toBe("muse-glimmer-1.5-30b-24");
  });

  test("budget de VRAM : le premier qui y tient, sinon c'est le budget qui est dit", () => {
    basalt.noteBasaltFailure(model.id, "crash");
    const roomy = { card: card({ vramTotalMiB: 32607 }) };
    const only16 = (m: { id: string }) => m.id === "muse-glimmer-1.5-30b-16";
    expect(ask(roomy).model.id).toBe("muse-glimmer-1.5-30b-24");
    expect(ask({ ...roomy, fits: only16 }).model.id).toBe("muse-glimmer-1.5-30b-16");
    expect(() => ask({ ...roomy, fits: only16, usable: (m) => !only16(m) })).toThrow(/Installe « Muse Glimmer 1\.5 30B — 16 Go/);
    expect(() => ask({ ...roomy, fits: () => false })).toThrow(/ne tient dans ton budget de VRAM/);
  });

  test("une panne d'un paquet ne condamne pas les autres, une panne du moteur si", () => {
    const pack = findModel("muse-glimmer-1.5-30b-basalt-12")!;
    basalt.noteBasaltFailure(model.id, "context");
    expect(basalt.basaltFailed(pack.id)).toBeNull();
    basalt.noteBasaltFailure(model.id, "cublas");
    expect(basalt.basaltFailed(pack.id)).toMatch(/cuBLAS/);
  });

  test("rien pour le remplacer : dit quoi installer", () => {
    basalt.noteBasaltFailure(model.id, "crash");
    expect(() => ask({ usable: () => false })).toThrow(/Installe « Muse Glimmer 1\.5 30B — 16 Go.*et le moteur llama\.cpp/);
  });

  test("remplaçant : la RAM compte, installé ou non", () => {
    basalt.noteBasaltFailure(model.id, "crash");
    expect(findModel("muse-glimmer-1.5-30b-16")!.minRamGb).toBe(24);
    expect(() => ask({ ramGb: 16 })).toThrow(/Aucun modèle llama\.cpp équivalent ne tient sur ce PC/);
    expect(() => ask({ ramGb: 16, usable: () => false })).not.toThrow(/Installe/);
  });

  test("carte de 12 Go : aucun relais, c'est dit avant comme après", () => {
    const pack = findModel("muse-glimmer-1.5-30b-basalt-12")!;
    basalt.noteBasaltFailure(pack.id, "crash");
    // Uncensored: its own stand-ins, never the censored ones by surprise.
    const free = findModel("muse-glimmer-1.5-30b-uncensored-basalt-16")!;
    const ask = (over: object) => basalt.servingModel(free, { card: card(), exe: null, models: MODELS, usable: () => true, ramGb: 32, eligible: true, ...over });
    expect(ask({}).model.id).toBe("muse-glimmer-1.5-30b-uncensored-16");
    for (const eligible of [true, false]) expect(() => ask({ eligible, usable: (m: CatalogModel) => m.id === "muse-glimmer-1.5-30b-16" })).toThrow(/Installe « Muse Glimmer 1\.5 30B non censuré — 16 Go/);
    expect(() => basalt.servingModel(pack, { card: card({ vramTotalMiB: 12227 }), exe: "x", models: MODELS, usable: () => true, ramGb: 64, eligible: true })).toThrow(/Aucun modèle llama\.cpp/);
    expect(pack.description).toMatch(/Sans relais/);
  });

  test("carte devenue incompatible, sans Muse : le meilleur modèle llama.cpp présent", () => {
    const here = (id: string) => (m: { id: string }) => m.id === id;
    const other = MODELS.find((m) => !basalt.isBasalt(m) && m.engine !== "ortaria" && !m.appleOnly && !m.id.startsWith("muse") && m.minVramGb <= 16 && (m.minRamGb ?? 0) <= 32)!;
    const served = ask({ eligible: false, usable: here(other.id) });
    expect(served.model.id).toBe(other.id);
    expect(served.notice).toMatch(/RTX 50.*sert à la place\.$/);
    // Muse first when it is there; a Basalt that merely failed only hands over to Muse.
    expect(ask({ eligible: false }).model.id).toBe("muse-glimmer-1.5-30b-16");
    basalt.noteBasaltFailure(model.id, "crash");
    expect(() => ask({ usable: here(other.id) })).toThrow(/Installe « Muse/);
  });

  test("moteur absent, carte non prévue", () => {
    expect(ask({ exe: null }).notice).toMatch(/pas installé/);
    expect(ask({ eligible: false }).notice).toMatch(/RTX 50/);
  });
});

describe("passerelle", () => {
  test("seules les routes des agents passent", () => {
    for (const route of ["/v1/chat/completions", "/v1/completions", "/v1/responses", "/v1/messages?beta=true"]) expect(basalt.basaltRoute("POST", route), route).toBe(true);
    for (const route of ["/v1/unload", "/v1/load", "/v1/cache/clear", "/v1/vram", "/v1/trace", "/slots", "/metrics", "/", "//v1/chat/completions", "/v1/../slots", "/v1/chat/completions/../../slots"]) {
      expect(basalt.basaltRoute("POST", route), route).toBe(false);
      expect(basalt.basaltRoute("GET", route), route).toBe(false);
    }
    expect(basalt.basaltRoute("GET", "/v1/chat/completions")).toBe(false);
  });

  test("/slots donne le compteur tok/s", () => {
    const row = { is_processing: true, state: "decoding", generated: 200, tok_s: 100, drafts_offered: 80, drafts_accepted: 60 };
    expect(basalt.slotToTimings([{ is_processing: false }, row])).toEqual({ predicted_n: 200, predicted_ms: 2000, predicted_per_second: 100, draft_n: 80, draft_n_accepted: 60 });
    expect(basalt.slotToTimings([{ ...row, state: "prefill" }])).toBeNull();
    expect(basalt.slotToTimings({ error: "x" })).toBeNull();
  });
});

describe("processus et disque", () => {
  test("seuls les descendants de nos processus sont à nous", () => {
    const rows: [number, number][] = [[30, 20], [20, 10], [10, 1], [50, 40], [40, 1]];
    expect(basalt.treeOf(rows, [10]).sort()).toEqual([10, 20, 30]);
    // Launcher and first Python gone: the tree noted earlier still finds the last one.
    expect(basalt.treeOf([[30, 20], [50, 40]], [10, 20])).toEqual([30]);
    expect(basalt.treeOf(rows, [999])).toEqual([]);
  });

  test("place insuffisante", () => {
    expect(basaltDiskProblem(1e9, 525e6)).toMatch(/Pas assez de place.*2,0 Go libres.*il en reste 0,9/);
    expect(basaltDiskProblem(3e9, 525e6)).toBeNull();
    expect(basaltDiskProblem(null, 525e6)).toBeNull();
  });

  test("dossiers protégés du nettoyage de llama.cpp", () => {
    expect(["basalt-v0.11.0", "basalt-v0.11.0.tmp", "_download_basalt"].every(isBasaltEntry)).toBe(true);
    expect(isBasaltEntry("b13494-cuda-13.5")).toBe(false);
  });

  test("port libre reconnu", async () => expect(await basalt.portBusy(ENGINE_PORT)).toBe(false));
});
