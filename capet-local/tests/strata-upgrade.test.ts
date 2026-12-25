// Strata d'une version à l'autre : l'ancien sert jusqu'à l'arrivée du nouveau, puis il est retiré.
import { HOME } from "./helpers";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { STRATA_RUNTIME } from "../server/catalog";
import { dropOlderStrata, findServerExe, olderStrataExe } from "../server/runtime";

const at = (name: string) => join(HOME, "runtime", name);
function fakeStrata(name: string): string {
  for (const file of ["app/python/python.exe", "app/serve/server.py", "engine/strata-nemochonk.exe", "engine/cublas64_13.dll", "engine/cublasLt64_13.dll"]) {
    mkdirSync(join(at(name), file, ".."), { recursive: true });
    writeFileSync(join(at(name), file), "x");
  }
  return join(at(name), "app", "python", "python.exe");
}
const wanted = () => findServerExe("cuda-13.5", STRATA_RUNTIME.dirName, "strata");

test("l'ancien moteur sert, sans passer pour le nouveau", () => {
  expect(olderStrataExe()).toBe(null);
  mkdirSync(join(at("strata-data"), "profiles"), { recursive: true });
  const old = fakeStrata("strata-0.1.94");
  expect(wanted()).toBe(null);
  expect(olderStrataExe()).toBe(old);
  dropOlderStrata(); // Le nouveau n'est pas là : rien ne part.
  expect(existsSync(old)).toBe(true);
});

test.skipIf(process.platform !== "win32")("un ancien moteur qui tourne garde tous ses fichiers, puis s'en va", async () => {
  const exe = fakeStrata(STRATA_RUNTIME.dirName);
  const running = spawn("cmd.exe", ["/c", "pause"], { cwd: join(at("strata-0.1.94"), "app"), stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  await wait(300);
  dropOlderStrata();
  expect(existsSync(join(at("strata-0.1.94"), "engine", "strata-nemochonk.exe"))).toBe(true);
  expect(existsSync(join(at("strata-0.1.94"), "app", "serve", "server.py"))).toBe(true);
  const over = once(running, "exit");
  running.kill();
  await over;
  await wait(300);
  dropOlderStrata();
  expect(existsSync(at("strata-0.1.94"))).toBe(false);
  expect(existsSync(at("strata-0.1.94.old"))).toBe(false);
  expect(wanted()).toBe(exe);
  expect(existsSync(join(at("strata-data"), "profiles"))).toBe(true);
});
