// Steps of install.sh (macOS, Linux) that edit JSON or talk to the plugin, run by Bun.
// Usage: bun install-helper.mjs <command> [args...]
//   enable-plugins <paseo-config.json>
//   wait-gateway <seconds>
//   model <paseo-cli> <paseo-config.json> <plugin-settings.json>   (engine, model, agent)
//   model-standalone <settings.json>                               (engine, model; mode --orca)
//   omp-wrapper <dest>                                             (commande omp de l'IA locale ; mode --orca)
//   remove-provider <paseo-config.json>                            (uninstall)
//   migrate-agents <paseo-home>                                    (run while the Paseo service is stopped)

import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const GATEWAY = "http://127.0.0.1:8190";
const PLUGIN_ID = "capet-local";

const color = (code) => (t) => (process.stdout.isTTY ? `\x1b[${code}m${t}\x1b[0m` : t);
const green = color(32);
const yellow = color(33);
const red = color(31);
const ok = (t) => console.log(`  ${green("OK")}  ${t}`);
const warn = (t) => console.log(`  ${yellow("!")}   ${t}`);
const fail = (t) => {
  console.log(`  ${red("X")}   ${t}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gb = (bytes) => (bytes / 1024 ** 3).toFixed(1).replace(".", ",");

const readJson = (file) => JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
const writeJson = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
};

async function api(method, path, body, timeoutMs = 60_000) {
  const res = await fetch(`${GATEWAY}/capet/${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

async function status() {
  try {
    return await api("GET", "status", undefined, 15_000);
  } catch {
    return null;
  }
}

async function waitGateway(seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const s = await status();
    if (s) return s;
    await sleep(3000);
  }
  return null;
}

function paseo(cli, ...args) {
  const run = Bun.spawnSync([cli, ...args], { stdout: "pipe", stderr: "pipe" });
  return `${run.stdout.toString()}${run.stderr.toString()}`;
}

/** Third-party plugins only load with "pluginsEnabled": true (no CLI flag for it). */
function enablePlugins(config) {
  const json = readJson(config);
  if (json.pluginsEnabled === true) return;
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  copyFileSync(config, `${config}.capet-install-${stamp}.bak`);
  json.pluginsEnabled = true;
  writeJson(config, json);
  ok("Plugins tiers activés dans Paseo");
}

/**
 * Engine, model, then the agent. `paseo` is { cli, config } with Paseo, null without it (--orca):
 * the plugin then runs as a service that rereads its settings file by itself, and the agent is
 * the `omp` command (omp-wrapper), not an entry in Paseo's config.
 */
async function modelStep(paseoSetup, settingsFile) {
  let s = await status();
  if (!s) fail("Le plugin ne répond pas. Relance l'installation.");
  if (!s.runtime.installed) {
    console.log("  Téléchargement du moteur llama.cpp...");
    try {
      await api("POST", "install-runtime", {}, 1_800_000);
    } catch (error) {
      fail(`Moteur non installé : ${error.message}`);
    }
    s = await status();
  }
  if (!s?.runtime.installed) fail("Le moteur llama.cpp ne s'est pas installé. Relance l'installation.");
  ok("Moteur llama.cpp installé");

  let chosen = null;
  if (existsSync(settingsFile)) {
    try {
      chosen = readJson(settingsFile).values?.modelId ?? null;
    } catch {}
  }
  const model = s.models.find((m) => m.id === chosen) ?? s.models.find((m) => m.tier === "recommended");
  if (!model) {
    warn("Aucun modèle conseillé pour cette machine : choisis-en un dans Paseo > IA locale.");
    return;
  }
  ok(`${model.id === chosen ? "Modèle choisi" : "Modèle conseillé"} : ${model.label} (${gb(model.sizeBytes)} Go)`);
  if (model.id !== chosen) {
    // Keep the other settings: only the model is chosen here.
    let saved = {};
    try {
      saved = readJson(settingsFile).values ?? {};
    } catch {}
    writeJson(settingsFile, { version: 1, values: { ...saved, modelId: model.id } });
    if (paseoSetup) paseo(paseoSetup.cli, "plugin", "reload", PLUGIN_ID);
    else await sleep(5000); // the service polls its settings file every 2 s
    if (!(await waitGateway(120))) fail("Le plugin ne répond plus après le choix du modèle.");
  }

  // Live progress; the plugin resumes on network cuts, restart it if it gives up.
  let tries = 0;
  for (;;) {
    const m = (await status())?.models.find((x) => x.id === model.id);
    if (m?.installed) break;
    if (!m?.download || m.download.state !== "running") {
      if (tries >= 5) {
        process.stdout.write("\n");
        fail(`Téléchargement du modèle impossible : ${m?.download?.error ?? "erreur inconnue"}`);
      }
      tries++;
      await api("POST", "download-model", { modelId: model.id }).catch(() => {});
      await sleep(3000);
      continue;
    }
    const d = m.download;
    const pct = d.total > 0 ? Math.floor((100 * d.done) / d.total) : 0;
    process.stdout.write(`\r  Téléchargement du modèle : ${gb(d.done)} / ${gb(d.total)} Go (${pct} %)   `);
    await sleep(3000);
  }
  process.stdout.write("\n");
  ok("Modèle téléchargé");

  // Existing Unsloth Qwen4 file with earlier MTP: patch blk.40.* in place (~0.5 GB) instead of re-downloading.
  await sleep(2000);
  const mtpCheck = (await status())?.models.find((x) => x.id === model.id);
  if (mtpCheck?.mtpUpdateBytes > 0) {
    console.log(`  Mise à jour MTP disponible (${gb(mtpCheck.mtpUpdateBytes)} Go sur place, +9 à +19 % de vitesse)...`);
    let mtpTries = 0;
    for (;;) {
      const m = (await status())?.models.find((x) => x.id === model.id);
      if (!m?.mtpUpdateBytes && m?.mtpUpdate?.state !== "running") {
        process.stdout.write("\n");
        if (m?.mtpUpdate?.state === "error") warn(`Patch MTP ignoré : ${m.mtpUpdate.error}`);
        else ok("MTP mis à jour sur place");
        break;
      }
      if (!m?.mtpUpdate || m.mtpUpdate.state !== "running") {
        if (mtpTries >= 2) {
          process.stdout.write("\n");
          warn(`Patch MTP ignoré : ${m?.mtpUpdate?.error ?? "erreur inconnue"}`);
          break;
        }
        mtpTries++;
        try {
          await api("POST", "download-model", { modelId: model.id, part: "mtp" });
        } catch (error) {
          warn(`Patch MTP ignoré : ${error.message}`);
          break;
        }
        await sleep(2000);
        continue;
      }
      const d = m.mtpUpdate;
      const pct = d.total > 0 ? Math.floor((100 * d.done) / d.total) : 0;
      process.stdout.write(`\r  Patch MTP : ${gb(d.done)} / ${gb(d.total)} Go (${pct} %)   `);
      await sleep(2000);
    }
  }

  console.log("  Chargement du modèle (une à deux minutes)...");
  let e;
  try {
    e = await api("POST", "apply", {}, 1_800_000);
  } catch (error) {
    fail(`Le modèle ne s'est pas chargé : ${error.message}`);
  }
  if (e.state !== "ready") {
    // The engine's own last words say more than its exit code (a missing library, for one).
    const last = (e.logTail ?? []).map((line) => String(line).trim()).filter(Boolean).at(-1);
    fail(`Le modèle ne s'est pas chargé : ${e.error}${last ? ` : ${last}` : ""} (journal : logs/llama-server.log)`);
  }
  ok(`Modèle chargé : ${Math.round(e.ctx / 1024)}K de contexte, ${e.vision ? "avec la vision" : "sans la vision"}`);
  if (e.notice) warn(e.notice);
  if (!paseoSetup) return;

  // The plugin only gets a Paseo client once the app opens: register the agent here.
  const { cli, config } = paseoSetup;
  const entry = await api("GET", "provider", undefined, 30_000);
  const json = readJson(config);
  json.agents ??= {};
  json.agents.providers ??= {};
  json.agents.providers[entry.id] = entry.entry;
  writeJson(config, json);
  paseo(cli, "reload");
  const providers = paseo(cli, "provider", "ls");
  if (/IA locale|capet-local/.test(providers)) ok("Agent « IA locale » ajouté à Paseo");
  else warn("Agent « IA locale » ajouté ; il apparaîtra à l'ouverture de Paseo.");
}

/** The one model agents use since 0.3.3 (capet-local/server/omp.ts, LOCAL_MODEL_ID). */
const LOCAL_MODEL = `${PLUGIN_ID}/local`;

/**
 * Agents created by older versions are saved with one model id per model
 * (capet-local/swift15-27b-iq4…). Those ids are gone: their model picker would show the
 * raw id, and a new workspace starts from the last agent's model, so it would show it too.
 * Point them at the one entry. Paseo keeps agents in memory: only while its service is stopped.
 */
function migrateAgents(paseoHome) {
  const root = join(paseoHome, "agents");
  if (!existsSync(root)) return;
  const backup = join(paseoHome, `agents-avant-ia-locale-0.3.4`);
  let changed = 0;
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    for (const name of readdirSync(join(root, project.name))) {
      if (!name.endsWith(".json")) continue;
      const file = join(root, project.name, name);
      try {
        const agent = readJson(file);
        if (agent.provider !== PLUGIN_ID) continue;
        let touched = false;
        for (const holder of [agent.config, agent.runtimeInfo, agent.persistence?.metadata]) {
          if (holder && typeof holder.model === "string" && holder.model !== LOCAL_MODEL) {
            holder.model = LOCAL_MODEL;
            touched = true;
          }
        }
        if (!touched) continue;
        mkdirSync(join(backup, project.name), { recursive: true });
        copyFileSync(file, join(backup, project.name, name));
        writeFileSync(file, JSON.stringify(agent, null, 2));
        changed++;
      } catch {
        // Not an agent record we understand: leave it alone.
      }
    }
  }
  if (changed > 0) ok(`${changed} agent(s) IA locale mis à jour pour le nouveau sélecteur de modèle`);
}

/** First line after the shebang of the omp command this installer writes: what it may replace. */
export const WRAPPER_MARK = "# capet-local:omp-wrapper";

const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

/**
 * The `omp` command of the local AI, for Orca (which starts agents by that name) or a
 * terminal: the very command and environment the plugin registers in Paseo (GET /capet/provider:
 * lean tools, isolated config, every cloud key blanked). --no-extensions also hides the
 * extensions Orca puts in ~/.omp/agent/extensions (agent status, title, prefill): loaded by
 * path instead, when Orca starts the agent. They add no tool, so no context.
 */
async function ompWrapper(dest) {
  if (existsSync(dest) && !readFileSync(dest, "utf8").includes(WRAPPER_MARK)) {
    warn(`${dest} existe déjà et ne vient pas de l'IA locale : laissé tel quel. Orca lancera cet omp-là.`);
    return;
  }
  const { entry } = await api("GET", "provider", undefined, 30_000);
  const lines = [
    "#!/usr/bin/env bash",
    WRAPPER_MARK,
    "# Oh My Pi sur l'IA locale (capet-local), pour Orca ou un terminal. Écrit par install.sh --orca :",
    "# relancer l'installation le régénère. Même commande que l'agent « IA locale » de Paseo.",
    ...Object.entries(entry.env).map(([key, value]) => `export ${key}=${shellQuote(value)}`),
    "EXT=()",
    'if [ -n "${ORCA_OMP_SOURCE_AGENT_DIR:-}" ]; then',
    '  for f in "$ORCA_OMP_SOURCE_AGENT_DIR"/extensions/orca-*.ts; do',
    "    [ -f \"$f\" ] && grep -q '@orca-managed-pi-extension' \"$f\" || continue",
    '    case " $* " in *" $f "*) continue ;; esac   # déjà passée par Orca',
    '    EXT+=(-e "$f")',
    "  done",
    "fi",
    `exec ${entry.command.map(shellQuote).join(" ")} "\${EXT[@]}" "$@"`,
    "",
  ];
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, lines.join("\n"));
  chmodSync(dest, 0o755);
  ok(`Commande omp de l'IA locale : ${dest}`);
}

const [command, ...args] = process.argv.slice(2);
switch (command) {
  case "enable-plugins":
    enablePlugins(args[0]);
    break;
  case "wait-gateway":
    process.exit((await waitGateway(Number(args[0] ?? 180))) ? 0 : 1);
    break;
  case "migrate-agents":
    migrateAgents(args[0]);
    break;
  case "remove-provider": {
    const json = readJson(args[0]);
    if (json.agents?.providers?.[PLUGIN_ID]) {
      copyFileSync(args[0], `${args[0]}.capet-uninstall-${Date.now()}.bak`);
      delete json.agents.providers[PLUGIN_ID];
      writeJson(args[0], json);
      ok("Agent « IA locale » retiré de Paseo");
    }
    break;
  }
  case "model":
    await modelStep({ cli: args[0], config: args[1] }, args[2]);
    break;
  case "model-standalone":
    await modelStep(null, args[0]);
    break;
  case "omp-wrapper":
    await ompWrapper(args[0]);
    break;
  default:
    fail(`Commande inconnue : ${command}`);
}
