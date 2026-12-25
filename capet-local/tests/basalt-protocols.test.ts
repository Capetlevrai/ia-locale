// Streams cut short, API by API: each has its own last event, and its own way to report an error.
import { log, pluginBench } from "./helpers";
import { expect } from "bun:test";

const { ask, basalt, engine, on, running } = await pluginBench();
const ends: Record<string, string> = {
  "/v1/chat/completions": "data: [DONE]",
  "/v1/completions": "data: [DONE]",
  "/v1/messages": "event: message_stop",
  "/v1/responses": "event: response.completed",
};
const say = async (path: string, word: string) => {
  const res = await ask({ messages: [{ role: "user", content: word }], input: word, prompt: word }, path);
  return res.text();
};
const events = (text: string) => text.trim().split("\n\n");

on("fin normale intacte ; coupure signalée dans la forme de l'API ; erreur ordinaire laissée telle quelle", async () => {
  for (const [path, end] of Object.entries(ends)) {
    const whole = await say(path, "bonjour");
    expect(events(whole).at(-1), path).toContain(end);
    expect(whole, path).not.toContain(basalt.BASALT_DIED);

    const cut = await say(path, "coupe");
    expect(cut, path).not.toContain(end);
    const last = events(cut).at(-1)!;
    const data = JSON.parse(last.slice(last.indexOf("data: ") + 6));
    if (path === "/v1/messages") {
      expect(last).toMatch(/^event: error\n/);
      expect(data).toEqual({ type: "error", error: { type: "api_error", message: basalt.BASALT_DIED } });
    } else if (path === "/v1/responses") {
      expect(last).toMatch(/^event: error\n/);
      expect(data).toMatchObject({ type: "error", message: basalt.BASALT_DIED });
    } else {
      expect(data).toEqual({ error: { type: "server_error", message: basalt.BASALT_DIED } });
    }

    const torn = await say(path, "tronque");
    expect(events(torn).at(-1), path).toContain(basalt.BASALT_DIED);
    expect(torn, path).not.toContain(end);

    if (path !== "/v1/completions") {
      const refused = await say(path, "refuse");
      expect(refused, path).toContain("restarts it");
      expect(refused, path).not.toContain(basalt.BASALT_DIED);
    }
  }
  // None of that is the engine's death: it still serves.
  expect(engine.isReady()).toBe(true);
  expect(running().length).toBe(4);
  expect(log("launcher").length).toBe(1);
}, 90_000);

for (const path of Object.keys(ends).slice(1)) {
  on(`moteur mort seul pendant ${path}`, async () => {
    await say(path, "bonjour");
    const text = await say(path, "casse");
    expect(text).toContain(basalt.BASALT_DIED);
    expect(text).not.toContain("restarts it");
    expect(text).not.toContain(ends[path]);
    expect(engine.isReady()).toBe(false);
  }, 40_000);
}
