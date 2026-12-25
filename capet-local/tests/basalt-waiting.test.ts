// Another model was asked for during an answer, and Basalt dies before the end of it.
import { log, pluginBench, until } from "./helpers";
import { expect } from "bun:test";

const { ask, engine, gateway, llama, on, status } = await pluginBench();

for (const word of ["casse", "meurs", "bonjour"]) {
  on(`modèle demandé pendant la réponse, puis « ${word} » : il se charge`, async () => {
    const answer = await ask({ messages: [{ role: "user", content: word }] });
    const applied = fetch(`${gateway}/capet/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ modelId: llama.id }) });
    await answer.text();
    expect((await applied).status).toBe(200);
    await until(() => engine.isReady());
    expect((await status()).engine).toMatchObject({ state: "ready", modelId: llama.id });
    expect(log("engine").length).toBe(1);
    expect(log("llama").length).toBe(1);
  }, 40_000);
}
