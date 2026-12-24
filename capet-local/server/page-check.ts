import { join } from "node:path";
import { paths } from "./paths";

export const PAGE_CHECK = join(paths.omp, "page-check.mjs");

/**
 * OMP extension of the live demo profile. Its agent only reads and writes files: it cannot run
 * what it writes, and shipped pages that crash on load (measured on Muse: 3 Tetris out of 7).
 * After each write or edit of an HTML page, open it in a headless Chrome, press its main button
 * and a few keys, then append the JavaScript errors to the tool result. The user's prompt is
 * untouched. Chrome keeps the GPU: in software, games ran in slow motion and an instant defeat went
 * unseen; the model is idle meanwhile. Any failure of the check itself leaves the result as it was.
 */
export function pageCheckScript(): string {
  return `import { existsSync, readFileSync } from "node:fs";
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

// Runs in the page. The main start button a visitor can really click, clicked if asked.
function startButton(click) {
  const usable = [...document.querySelectorAll("button")].filter((x) => {
    if (!/jouer|start|commencer|marrer|lancer|play/i.test(x.textContent) || /comment|how|rejouer|pause|replay/i.test(x.textContent)) return false;
    x.scrollIntoView({ block: "nearest" });
    const q = x.getBoundingClientRect();
    const top = document.elementFromPoint(q.x + q.width / 2, q.y + q.height / 2);
    return q.width && (top === x || x.contains(top));
  });
  if (!usable.length) return null;
  const label = usable[0].textContent.trim().slice(0, 40);
  if (click) { usable[0].click(); usable[0].blur(); }
  return label;
}

async function open(browser, file) {
  // Own context: Chrome freezes the animations of a background tab.
  const page = await (await browser.createBrowserContext()).newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.goto(pathToFileURL(file).href, { waitUntil: "load", timeout: 4000 });
  await wait(300);
  return page;
}

/** A visitor who reads the menu first: does the start button wait for them? */
async function slowVisitor(browser, file) {
  const page = await open(browser, file);
  const before = await page.evaluate(startButton, false);
  await wait(1700);
  const after = await page.evaluate(startButton, false);
  // Written in the page, yet removed or covered by its own script before anyone can click it.
  const planned = [...readFileSync(file, "utf8").matchAll(/<button[^>]*>([^<]*)</gi)].map((m) => m[1].trim())
    .find((t) => /jouer|start|commencer|marrer|lancer|play/i.test(t) && !/comment|how|rejouer|pause|replay/i.test(t));
  if (!before && !after && planned) return "Le bouton « " + planned + " » du HTML n'est jamais visible ni cliquable à l'ouverture : impossible de démarrer.";
  return before && !after
    ? "Le bouton « " + before + " » disparaît tout seul moins de 2 s après l'ouverture : impossible de démarrer." : null;
}

/** A visitor who starts and touches nothing: the game must neither be lost nor won at once. */
async function idlePlayer(browser, file) {
  const page = await open(browser, file);
  // Only what appears after the start counts: rules shown in the menu may use the same words.
  const ended = () => ["game ?over|partie termin|vous avez perdu|tu as perdu", "victoire|gagné|niveau (termin|2)|level 2"]
    .map((words) => new RegExp(words, "i").test(document.body.innerText));
  const before = await page.evaluate(ended);
  const started = await page.evaluate(startButton, true);
  if (!started) return null;
  await wait(4000);
  const after = await page.evaluate(ended);
  if (after[0] && !before[0]) return "La partie est perdue moins de 4 s après le départ, sans rien toucher : injouable. Causes fréquentes : plusieurs boucles requestAnimationFrame en même temps, ou un départ trop difficile.";
  if (after[1] && !before[1]) return "Le niveau est gagné tout seul moins de 4 s après le départ, sans rien toucher : les éléments du jeu (briques, ennemis...) sont mal initialisés.";
  return null;
}

/** Where a page stuck in a loop is looping: without it Muse rewrote the whole game three times. */
async function stuckAt(cdp, file) {
  const paused = new Promise((resolve) => cdp.once("Debugger.paused", (event) => resolve(event.callFrames)));
  void cdp.send("Debugger.pause").catch(() => {});
  const frames = await Promise.race([paused, wait(1500).then(() => null)]);
  if (!frames?.length) return "";
  const lines = readFileSync(file, "utf8").split("\\n");
  return "\\nCode en cours d'exécution au moment du blocage (la boucle fautive est l'une de ces lignes) :" + frames.slice(0, 4).map((f) => {
    const { lineNumber, columnNumber } = f.location;
    const from = Math.max(0, columnNumber - 60);
    return "\\n- ligne " + (lineNumber + 1) + (f.functionName ? ", fonction " + f.functionName : "") + " : " + (lines[lineNumber] ?? "").slice(from, from + 170).trim();
  }).join("");
}

async function inspect(browser, file, watch) {
  const page = await (await browser.createBrowserContext()).newPage();
  await page.setViewport({ width: 1280, height: 800 });
  const errors = [];
  // Through CDP: puppeteer's pageerror has no position for syntax errors, and without the line
  // Muse guessed for two minutes. Pages are written in long lines, hence the excerpt.
  const cdp = await page.createCDPSession();
  await cdp.send("Runtime.enable");
  await cdp.send("Debugger.enable");
  watch.stuckAt = () => stuckAt(cdp, file).catch(() => "");
  cdp.on("Runtime.exceptionThrown", ({ exceptionDetails: d }) => {
    const at = d.stackTrace?.callFrames?.[0] ?? d;
    const message = String(d.exception?.description ?? d.text).split("\\n")[0].slice(0, 200);
    let where = "";
    if (at.lineNumber >= 0) {
      where = " (ligne " + (at.lineNumber + 1) + ", colonne " + (at.columnNumber + 1) + ")";
      try {
        const own = !at.url || at.url === pathToFileURL(file).href;
        const line = own ? readFileSync(file, "utf8").split("\\n")[at.lineNumber] : "";
        const from = Math.max(0, at.columnNumber - 90);
        if (line?.trim()) where += "\\n  code : " + line.slice(from, at.columnNumber) + " <<<ICI>>> " + line.slice(at.columnNumber, at.columnNumber + 50).trimEnd();
      } catch {}
    }
    errors.push(message + where);
  });
  page.on("dialog", (d) => void d.dismiss().catch(() => {}));
  await page.goto(pathToFileURL(file).href, { waitUntil: "load", timeout: 4000 });
  await wait(300);
  const button = await page.evaluate(startButton, true);
  await wait(900);
  for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Space"]) {
    await page.keyboard.press(key);
    await wait(60);
  }
  await wait(200);
  const text = await page.evaluate(() => document.body.innerText.replace(/\\s+/g, " ").trim().slice(0, 600));
  // What the text cannot tell: labels out of the screen, canvases nothing was drawn on.
  const seen = await page.evaluate(() => {
    scrollTo(0, 0);
    const scrolls = document.scrollingElement.scrollHeight > innerHeight + 2 && getComputedStyle(document.body).overflowY !== "hidden";
    // Side, overflow and tallest block: told only "text is cut", Muse shrank the width of a page that was too high.
    const cut = [];
    const over = { haut: 0, gauche: 0, droite: 0, bas: 0 };
    let last = null;
    for (const x of document.querySelectorAll("body *")) {
      if (x.children.length || !x.textContent.trim() || /^(SCRIPT|STYLE)$/.test(x.tagName) || !x.checkVisibility?.({ opacityProperty: true })) continue;
      const q = x.getBoundingClientRect();
      if (!q.width) continue;
      const out = { haut: -q.top, gauche: -q.left, droite: q.right - innerWidth, bas: scrolls ? 0 : q.bottom - innerHeight };
      const sides = Object.keys(out).filter((side) => out[side] > 3);
      if (!sides.length) continue;
      if (out.bas > 3 && out.bas > over.bas) last = x;
      for (const side of sides) over[side] = Math.max(over[side], Math.round(out[side]));
      cut.push(x.textContent.trim().slice(0, 25) + " (" + sides.join(", ") + ")");
    }
    let hint = "";
    if (over.haut || over.bas) {
      hint = " La page est trop HAUTE de " + (over.haut + over.bas) + " px : réduis des hauteurs, pas des largeurs.";
      // The column that sticks out, and what takes the most room in it.
      while (last?.parentElement && last.getBoundingClientRect().height < innerHeight * 0.6) last = last.parentElement;
      const big = last && [...last.children].sort((m, n) => n.getBoundingClientRect().height - m.getBoundingClientRect().height)[0];
      if (big) hint += " Bloc le plus haut de la colonne qui dépasse : <" + big.tagName.toLowerCase() + (big.id ? " id=" + big.id : big.classList[0] ? " class=" + big.classList[0] : "") + "> « " + big.textContent.trim().replace(/\\s+/g, " ").slice(0, 30) + " », " + Math.round(big.getBoundingClientRect().height) + " px.";
    } else if (over.gauche || over.droite) hint = " La page est trop LARGE de " + (over.gauche + over.droite) + " px.";
    const blank = [...document.querySelectorAll("canvas")].filter((c) => {
      try {
        const g = c.width && c.height && c.getContext("2d");
        return g && !g.getImageData(0, 0, c.width, c.height).data.some(Boolean);
      } catch { return false; }
    }).map((c) => c.id || "sans id");
    return { cut: cut.slice(0, 5), hint, blank };
  });
  return { errors: [...new Set(errors)].slice(0, 5), button, text, ...seen };
}

const htmlOf = (input) => {
  const named = input?.path ?? /\\[([^\\]#]+\\.html?)[#\\]]/i.exec(String(input?.input ?? ""))?.[1];
  return typeof named === "string" && /\\.html?$/i.test(named) ? named : null;
};

export default function (pi) {
  // Several edits in one message: only the page they leave behind is worth opening.
  let pending = 0;
  let failures = 0;
  pi.on("message_end", (event) => {
    if (event.message?.role !== "assistant" || !Array.isArray(event.message.content)) return;
    pending = event.message.content.filter((p) => p.type === "toolCall" && /^(write|edit)$/.test(p.name) && htmlOf(p.arguments)).length;
  });
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    const named = htmlOf(event.input);
    if (!named || !chrome) return;
    pending -= 1;
    if (pending > 0) return;
    const file = isAbsolute(named) ? named : join(ctx.cwd, named);
    if (!existsSync(file)) return;
    let browser;
    const watch = { stuckAt: async () => "" };
    try {
      const loaded = createRequire(import.meta.url)(PUPPETEER);
      browser = await (loaded.default ?? loaded).launch({ executablePath: chrome, headless: true, args: ["--mute-audio"], timeout: 8000 });
      const r = await Promise.race([
        Promise.all([inspect(browser, file, watch), slowVisitor(browser, file), idlePlayer(browser, file)]).then(([main, ...play]) => {
          if (!main.errors.length) main.errors.push(...play.filter(Boolean));
          return main;
        }),
        wait(8000).then(() => null),
      ]);
      const note = !r
        ? "Vérification dans Chrome : la page ne répond pas après 8 s (boucle infinie ?). Corrige-la." + (await watch.stuckAt())
        : r.errors.length
          ? "Vérification dans Chrome : ERREURS à corriger :\\n- " + r.errors.join("\\n- ")
          : "Vérification dans Chrome : aucune erreur JavaScript." +
            (r.button ? " Après un clic sur « " + r.button + " »" : " Après l'ouverture") +
            ", une seconde d'attente, puis flèches et Espace pressés une fois, texte visible : " + r.text +
            (r.cut.length ? "\\nTexte coupé par le bord de l'écran (1280x800), à corriger : " + r.cut.join(" | ") + "." + r.hint : "") +
            (r.blank.length ? "\\nCanvas encore vides (normal seulement s'il n'y a rien à y afficher) : " + r.blank.join(", ") : "") +
            (r.cut.length ? "" : "\\nSi la demande est remplie, conclus maintenant sans relire le fichier.");
      failures = !r || r.errors.length ? failures + 1 : 0;
      const stuck = failures >= 3 ? "\\n" + failures + " essais sans succès : n'édite plus par morceaux. Réécris " + named + " en entier avec write, en plus simple et avec des lignes courtes." : "";
      return { content: [...event.content, { type: "text", text: note + stuck }] };
    } catch (error) {
      // A page stuck in a loop never finishes loading: that is a finding, not a failed check.
      if (/navigation timeout/i.test(String(error))) {
        failures += 1;
        return { content: [...event.content, { type: "text", text: "Vérification dans Chrome : la page se bloque à l'ouverture (boucle infinie, souvent un while dont la condition ne devient jamais fausse). Corrige-la." + (await watch.stuckAt()) }] };
      }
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
