import { join } from "node:path";
import { paths } from "./paths";

export const PAGE_CHECK = join(paths.omp, "page-check.mjs");

/**
 * OMP extension of the live demo profile. Its agent only reads and writes files: it cannot run
 * what it writes, and shipped pages that crash on load (measured on Muse: 3 Tetris out of 7).
 * After each write or edit of an HTML page, open it in a headless Chrome, press its main button
 * and a few keys, then append the JavaScript errors to the tool result. The user's prompt is
 * untouched. No GPU: OBS needs it. Any failure of the check itself leaves the result as it was.
 */
export function pageCheckScript(): string {
  return `import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
const PUPPETEER = ${JSON.stringify(join(paths.base, "agent", "node_modules", "puppeteer-core"))};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean);
const chrome = [
  ...roots.map((r) => join(r, "Google/Chrome/Application/chrome.exe")),
  ...roots.map((r) => join(r, "Microsoft/Edge/Application/msedge.exe")),
].find((p) => existsSync(p));

async function inspect(browser, file) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 1000 });
  const errors = [];
  page.on("pageerror", (e) => {
    const at = /:(\\d+):\\d+\\)?\\s*$/m.exec(String(e?.stack ?? ""));
    errors.push(String(e?.message ?? e).slice(0, 200) + (at ? " (ligne " + at[1] + ")" : ""));
  });
  page.on("dialog", (d) => void d.dismiss().catch(() => {}));
  await page.goto(pathToFileURL(file).href, { waitUntil: "load", timeout: 4000 });
  await wait(300);
  const button = await page.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find((x) => {
      const q = x.getBoundingClientRect();
      const top = document.elementFromPoint(q.x + q.width / 2, q.y + q.height / 2);
      return q.width && (top === x || x.contains(top)) && /jouer|start|commencer|marrer|lancer|play/i.test(x.textContent);
    });
    if (!b) return null;
    b.click();
    b.blur();
    return b.textContent.trim().slice(0, 40);
  });
  await wait(900);
  for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Space"]) {
    await page.keyboard.press(key);
    await wait(60);
  }
  await wait(200);
  const text = await page.evaluate(() => document.body.innerText.replace(/\\s+/g, " ").trim().slice(0, 600));
  return { errors: [...new Set(errors)].slice(0, 5), button, text };
}

export default function (pi) {
  pi.on("tool_result", async (event, ctx) => {
    if (event.isError || (event.toolName !== "write" && event.toolName !== "edit")) return;
    const named = event.input?.path ?? /\\[([^\\]#]+\\.html?)[#\\]]/i.exec(String(event.input?.input ?? ""))?.[1];
    if (typeof named !== "string" || !/\\.html?$/i.test(named) || !chrome) return;
    const file = isAbsolute(named) ? named : join(ctx.cwd, named);
    if (!existsSync(file)) return;
    let browser;
    try {
      const loaded = createRequire(import.meta.url)(PUPPETEER);
      browser = await (loaded.default ?? loaded).launch({ executablePath: chrome, headless: true, args: ["--disable-gpu", "--mute-audio"], timeout: 8000 });
      const r = await Promise.race([inspect(browser, file), wait(8000).then(() => null)]);
      const note = !r
        ? "Vérification dans Chrome : la page ne répond pas après 8 s (boucle infinie ?). Corrige-la."
        : r.errors.length
          ? "Vérification dans Chrome : ERREURS JavaScript à corriger :\\n- " + r.errors.join("\\n- ")
          : "Vérification dans Chrome : aucune erreur JavaScript." +
            (r.button ? " Après un clic sur « " + r.button + " »" : " Après l'ouverture") +
            ", une seconde d'attente, puis flèches et Espace pressés une fois, texte visible : " + r.text;
      return { content: [...event.content, { type: "text", text: note }] };
    } catch (error) {
      pi.logger?.debug?.("page check skipped", { error: String(error) });
    } finally {
      const proc = browser?.process?.();
      await Promise.race([browser?.close?.().catch(() => {}), wait(2000)]);
      if (proc && proc.exitCode === null) proc.kill();
    }
  });
}
`;
}
