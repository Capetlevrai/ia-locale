// Agents' calls to Basalt, through the whole plugin.
import { log, pluginBench, until } from "./helpers";
import { expect } from "bun:test";
import { agentStats, turnStarted } from "../server/stats";

const { ask, basalt, engine, on, pack, running, treeNoted } = await pluginBench();

on("une demande d'agent : tout ce qui compte arrive, le compteur bouge, la clé est la nôtre", async () => {
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  turnStarted("agent", null);
  const live = new Set<number | null>();
  const watch = setInterval(() => live.add(agentStats()[0].current!.liveTokS), 50);
  const res = await ask({ reasoning_effort: "high", tools, messages: [{ role: "user", content: [{ type: "text", text: "regarde" }, image] }] });
  const text = await res.text();
  clearInterval(watch);
  expect(res.status).toBe(200);
  expect(text).toContain("data: [DONE]");
  expect(text).toContain('"content":"é "');
  // From /slots while it writes, then the last chunk's own figures.
  expect(live.has(87.5)).toBe(true);
  expect(agentStats()[0].current!.genTokens).toBe(101);
  expect(agentStats()[0].current!.genTokS).toBe(101);
  const [call] = log("basalt-request");
  expect(call.auth).toBe(`Bearer ${basalt.BASALT_KEY}`);
  expect(call.body!.model).toBe(pack.id);
  expect(call.body!.tools).toEqual(tools);
  expect(call.body!.reasoning_effort).toBe("high");
  expect(call.body!.reasoning_budget_tokens).toBeGreaterThan(0);
  expect(JSON.stringify(call.body!.messages)).toContain("base64,AAAA");
  expect(call.body!.temperature).toBe(pack.sampling.temp);
  expect(call.body!.top_p).toBe(pack.sampling.topP);
}, 40_000);

on("sans grammaire d'outils : un outil strict ne la rallume pas, un JSON imposé passe, les deux ensemble sont refusés", async () => {
  const parameters = { type: "object", properties: { path: { type: "string" } } };
  const tools = [{ type: "function", function: { name: "read", strict: true, parameters } }];
  const schema = { type: "object", properties: { ville: { type: "string" } } };
  await (await ask({ tools })).text();
  await (await ask({ response_format: { type: "json_schema", json_schema: { name: "fiche", schema } } })).text();
  await (await ask({ response_format: { type: "json_object" } })).text();
  await (await ask({ tools, tool_choice: "required" })).text();
  const both = await ask({ tools, response_format: { type: "json_object" } });
  expect(both.status).toBe(400);
  expect(await both.text()).toMatch(/JSON imposé et des outils/);
  const [plain, imposed, any, forced, ...rest] = log("basalt-request").map((call) => call.body!);
  expect(rest).toEqual([]);
  expect(plain.tools).toEqual([{ type: "function", function: { name: "read", parameters } }]);
  expect(imposed.response_format).toEqual({ type: "json_schema", json_schema: { name: "fiche", schema, strict: true } });
  expect(any.response_format).toEqual({ type: "json_schema", json_schema: { name: "json", schema: { type: "object" }, strict: true } });
  expect(forced.tool_choice).toBe("required");
  expect(log("launcher")[0].args).toContain("--no-grammar");
}, 40_000);

on("les commandes du moteur restent fermées", async () => {
  await (await ask()).text();
  for (const path of ["/v1/unload", "/v1/cache/clear", "/v1/trace", "/slots", "/props", "/metrics"]) {
    const res = await ask({}, path);
    expect(res.status, path).toBe(404);
    expect(await res.text()).toMatch(/pas ouverte aux agents/);
  }
  expect(log("basalt-other")).toEqual([]);
}, 40_000);

on("moteur mort en pleine réponse : une erreur dans le flux, jamais de rejeu ; la demande suivante va à llama.cpp", async () => {
  await (await ask()).text();
  await treeNoted();
  const text = await (await ask({ messages: [{ role: "user", content: "meurs" }] })).text();
  expect(text).toMatch(/le moteur s'est arrêté pendant la réponse/);
  expect(text).not.toContain("[DONE]");
  await until(() => running().length === 0);
  expect(log("basalt-request").length).toBe(2);
  expect(log("llama")).toEqual([]);
  const next = await ask();
  expect(await next.text()).toContain("[DONE]");
  expect(log("llama-request").length).toBe(1);
  expect(log("launcher").length).toBe(1);
}, 60_000);
