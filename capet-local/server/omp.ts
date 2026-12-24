import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { MODELS, type CatalogMcp, type CatalogModel } from "./catalog";
import { PAGE_CHECK, pageCheckScript } from "./page-check";
import { GATEWAY_PORT, paths, PROVIDER_ID } from "./paths";

export const OMP_CONFIG = join(paths.omp, "config.yml");

/**
 * OMP enables a cloud provider whenever its key is in the environment (a
 * user-level GROQ_API_KEY listed 27 Groq models next to the local one). The
 * agent gets all of them blanked: a local agent must never reach the cloud.
 * List from `omp --help` (OMP 18.8).
 */
export const OMP_CLOUD_KEYS = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_FOUNDRY_API_KEY", "OPENAI_API_KEY",
  "GEMINI_API_KEY", "COPILOT_GITHUB_TOKEN", "AZURE_OPENAI_API_KEY", "GROQ_API_KEY",
  "CEREBRAS_API_KEY", "XAI_API_KEY", "OPENROUTER_API_KEY", "KILO_API_KEY", "MISTRAL_API_KEY",
  "ZAI_API_KEY", "UMANS_AI_CODING_PLAN_API_KEY", "ABLITERATION_API_KEY", "MINIMAX_API_KEY",
  "OPENCODE_API_KEY", "CURSOR_ACCESS_TOKEN", "CLINE_API_KEY", "COMMAND_CODE_API_KEY",
  "CHARM_HYPER_API_KEY", "AI_GATEWAY_API_KEY", "STEPFUN_API_KEY", "HELMCODE_API_KEY",
  "WAFER_SERVERLESS_API_KEY", "YOLO_AUTO_API_KEY", "SINGULARITYAPI_DEV_API_KEY",
  "SINGULARITYAPI_TECH_API_KEY",
];

/** Tokens always left free after the trigger: one big tool result plus a reply. */
const COMPACTION_HEADROOM = 8192;

/**
 * OMP's defaults are tuned for cloud models: compact at ~82-85% of the window,
 * start a background LLM summary 8-32K tokens before that (which queues behind
 * the agent on llama.cpp's single slot), and summarize first. Locally: compact
 * late, drop old tool output first (no model call), summarize only if needed.
 */
function compactionTokens(ctx: number, percent: number): number {
  // A token count, so small contexts still keep 8K of headroom.
  return Math.max(Math.floor(ctx / 2), Math.min(Math.floor((ctx * percent) / 100), ctx - COMPACTION_HEADROOM));
}

function localCompaction(contexts: number[], percent: number) {
  const smallest = Math.min(...contexts);
  // One trigger serves every model the agent can switch to. Same context everywhere: a
  // token count. Otherwise a share of the window, the one that keeps the headroom on the
  // smallest context (OMP applies it to whichever model the agent is on).
  const same = contexts.every((ctx) => ctx === smallest);
  const trigger = same
    ? { thresholdTokens: compactionTokens(smallest, percent) }
    : { thresholdPercent: Math.max(50, Math.floor((compactionTokens(smallest, percent) / smallest) * 100)) };
  return {
    enabled: true,
    ...trigger,
    methodOrder: ["shake", "soft"],
    asyncEnabled: false,
    midTurnEnabled: true,
    keepRecentTokens: Math.min(20000, Math.floor(smallest / 4)),
    supersedeReads: true,
    dropUseless: true,
  };
}

/**
 * The one model agents see, under an id that never changes. Its NAME is the label of the
 * model that answers right now, so the model picker of every agent shows what is really
 * loaded. With one id per model, the picker kept the name an agent was opened with while
 * IA locale had loaded another model: two places disagreeing about which model answers.
 */
export const LOCAL_MODEL_ID = "local";

export interface OmpModel {
  model: CatalogModel;
  /** Context the engine gives this model: measured once loaded, estimated before. */
  ctx: number;
  temperature: number;
  /**
   * Live demo: new conversations start at "high"; the others stay selectable. Same Tetris prompt,
   * 5 runs each, judged by a rule-based tester: Muse 3/5 low, 3/5 medium, 5/5 high (38-75 s);
   * Swift Qwen4 2/5 low, 4/5 high.
   */
  highEffort?: boolean;
}

function modelEntry({ model, ctx, temperature, highEffort }: OmpModel, id: string = LOCAL_MODEL_ID) {
  const defaultLevel = highEffort && model.reasoningEfforts?.includes("high")
    ? "high"
    : model.reasoningEfforts?.includes("medium")
    ? "medium"
    : model.reasoningEfforts?.includes("high")
      ? "high"
      : model.reasoningEfforts?.[0];
  const thinking = model.reasoningEfforts
    ? { mode: "effort", efforts: model.reasoningEfforts, defaultLevel }
    : undefined;
  return {
    id,
    name: model.label,
    reasoning: true,
    // Always: with vision off, OMP's own text-only path ends in an English error
    // ("does not support image input"); the gateway swaps images for a note instead.
    input: ["text", "image"],
    // llama.cpp decodes images with stb (PNG/JPEG); WebP only works through ffprobe,
    // missing on a fresh PC: browser screenshots then failed with "400 Failed to load
    // image". "stb" makes OMP send PNG or JPEG instead of WebP.
    imageInputDecoder: "stb",
    contextWindow: ctx,
    // Reasoning and the answer share this cap. 32K (a cloud default) cut a
    // 20 KB file write in half after ~28K tokens of xhigh reasoning, and the
    // agent had to redo it in pieces. Local tokens cost nothing: allow half
    // the window (OMP still shrinks it to whatever space is left).
    maxTokens: Math.min(65536, Math.floor(ctx / 2)),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      ...model.ompCompat,
      extraBody: {
        reasoning_budget_tokens: -1,
        temperature,
        top_p: model.sampling.topP,
        top_k: model.sampling.topK,
        min_p: model.sampling.minP,
        presence_penalty: 0,
        repeat_penalty: 1,
      },
    },
    ...(thinking ? { thinking } : {}),
  };
}

/**
 * Write the isolated OMP agent dir: the local model (one entry, see LOCAL_MODEL_ID),
 * only the MCPs the user ticked, and every cloud provider disabled so OMP never reaches out.
 */
export function writeOmpConfig(
  entries: OmpModel[],
  defaultId: string,
  mcps: CatalogMcp[],
  compaction: { local: boolean; percent: number },
  demoFiles = false,
): void {
  // The default first: lists and fallbacks start with it.
  const ordered = [...entries].sort((a, b) => Number(b.model.id === defaultId) - Number(a.model.id === defaultId));
  const models = {
    providers: {
      [PROVIDER_ID]: {
        baseUrl: `http://127.0.0.1:${GATEWAY_PORT}/v1`,
        api: "openai-completions",
        auth: "none",
        models: [
          ...ordered.map((entry) => modelEntry(entry)),
          // Up to 0.3.2 each model had its own id, and OMP writes the model into every
          // conversation it saves: reopening one of those stops with « Could not restore
          // model capet-local/swift15-27b-iq4 » if the id is unknown. Keep the old ids as
          // doubles of the one entry. They stay out of the model picker (enabledModels below).
          ...MODELS.flatMap((old) => ordered.slice(0, 1).map((entry) => modelEntry(entry, old.id))),
        ],
      },
    },
  };

  // Every role on the agent's own model: a helper call (title, summary, subagent) must never
  // ask for another model than the one the agent is on, or the engine would swap models at
  // every step. No `default` role on purpose: with none configured, `@default` is the model
  // of the session, the one picked in the agent; a configured one would pin helpers to it.
  const roles = ["smol", "slow", "plan", "commit", "tiny", "task", "advisor", "vision", "memory"];
  const config = {
    modelRoles: Object.fromEntries(roles.map((role) => [role, "@default"])),
    enabledModels: [`${PROVIDER_ID}/${LOCAL_MODEL_ID}`],
    hideThinkingBlock: false,
    startup: { setupWizard: false, showSplash: false, quiet: true },
    lsp: { enabled: false },
    debug: { enabled: false },
    astEdit: { enabled: false },
    browser: { enabled: false },
    eval: { py: false, js: false, tools: { enabled: false } },
    find: { enabled: "off" },
    // Line-number edits made Muse overwrite a closing brace (off by one). Matching the text cannot.
    ...(demoFiles ? { edit: { mode: "replace" } } : {}),
    todo: { enabled: false },
    web_search: { enabled: true },
    fetch: { enabled: true },
    providers: { webKeyless: true, cacheWarming: "off" },
    telemetry: { otlpExportEnabled: false },
    dev: { autoqa: false },
    tools: { commandNotices: false },
    mcp: { startupTimeoutMs: 0, enableProjectConfig: false },
    ...(compaction.local ? { compaction: localCompaction(ordered.map((e) => e.ctx), compaction.percent) } : {}),
    disabledProviders: [
      "claude", "codex", "cursor", "gemini", "opencode", "windsurf", "cline", "vscode",
      "claude-plugins", "agent-plugins", "mcp-json", "omp-plugins", "agents",
    ],
  };

  if (demoFiles) writeFileSync(PAGE_CHECK, pageCheckScript());

  const filterPath = join(paths.omp, "mcp-filter.mjs");
  if (mcps.some((m) => m.allowedTools && m.allowedTools.length > 0)) {
    writeFileSync(filterPath, MCP_FILTER_SCRIPT);
  }

  const mcp = {
    mcpServers: Object.fromEntries(
      mcps.map((m) => {
        if (m.allowedTools && m.allowedTools.length > 0) {
          return [
            m.id,
            {
              command: "node",
              args: [filterPath, "--allow", m.allowedTools.join(","), "--", m.command, ...m.args],
              ...(m.env ? { env: m.env } : {}),
            },
          ];
        }
        return [m.id, { command: m.command, args: m.args, ...(m.env ? { env: m.env } : {}) }];
      }),
    ),
  };

  // OMP accepts JSON in .yml files (JSON is valid YAML).
  writeFileSync(join(paths.omp, "models.yml"), JSON.stringify(models, null, 2));
  writeFileSync(OMP_CONFIG, JSON.stringify(config, null, 2));
  writeFileSync(join(paths.omp, "mcp.json"), JSON.stringify(mcp, null, 2));
}

/**
 * Tiny stdio MCP proxy written alongside mcp.json: passes JSON-RPC through untouched except
 * `tools/list`, which is filtered to `--allow` names. Cuts Playwright MCP from 25 tools (~6.5K
 * tokens) down to 9 essential tools (~2.2K tokens) with zero external dependencies.
 */
const MCP_FILTER_SCRIPT = `import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const allowIdx = argv.indexOf("--allow");
if (sep < 0 || allowIdx < 0 || allowIdx + 1 >= sep || sep + 1 >= argv.length) {
  process.stderr.write("Usage: mcp-filter.mjs --allow tool1,tool2 -- <cmd> [args...]\\n");
  process.exit(2);
}
const allow = new Set(argv[allowIdx + 1].split(",").map((s) => s.trim()).filter(Boolean));
const cmd = argv[sep + 1];
const cmdArgs = argv.slice(sep + 2);

const child =
  process.platform === "win32"
    ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmd, ...cmdArgs], {
        stdio: ["pipe", "pipe", "inherit"],
        windowsHide: true,
      })
    : spawn(cmd, cmdArgs, { stdio: ["pipe", "pipe", "inherit"] });

process.stdin.pipe(child.stdin);
process.stdin.on("end", () => {
  try { child.stdin.end(); } catch {}
});

let buf = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const raw = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const msg = JSON.parse(trimmed);
      if (msg && msg.result && Array.isArray(msg.result.tools)) {
        msg.result.tools = msg.result.tools.filter((t) => t && allow.has(t.name));
        process.stdout.write(JSON.stringify(msg) + "\\n");
        continue;
      }
    } catch {}
    process.stdout.write(raw + "\\n");
  }
});

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    try { child.kill(sig); } catch {}
  });
}
`;
