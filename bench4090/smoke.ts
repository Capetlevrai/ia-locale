import { mock } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
const base = join(process.env.LOCALAPPDATA!, "CapetLocal");
const home = mkdtempSync(join(tmpdir(), "glimmer-test-"));
process.env.CAPET_LOCAL_HOME = home;
process.env.CAPET_GLIMMER_4090 = "1";
const turbo = process.argv.includes("--turbo");
process.env.CAPET_MISTRAL_4090 = "1";
const runtime = join(base, "runtime");
const paths = {base: home, runtime, models: join(base, "models"), logs: home,
  state: join(home,"state.json"), calibration: join(home,"calibration.json")};
mock.module("../capet-local/server/paths", () => ({paths, IS_WINDOWS:true, IS_MAC:false, EXE:".exe", ENGINE_PORT:18191}));

mock.module("@getpaseo/plugin/server", () => ({
  execCommand: promisify(execFile),
  spawnProcess(exe,args,options) { return spawn(exe,args,options); },
  terminateProcess: async proc => { proc.kill(); }
}));
const engine = await import("../capet-local/server/engine");
const {MODELS} = await import("../capet-local/server/catalog");
const model = MODELS.find(x=>x.id===(turbo?"mistral5-nemochonk-95b-ortaria-24":"muse-glimmer-1.5-30b-24"))!;
console.log(home);
try {
  await engine.start({model,exe:turbo?join(runtime,"ortaria-win-v2","ds4-server.exe"):join(runtime,"b13494-cuda-12.4","llama-server.exe"),variant:"cuda-12.4",
    speculative:turbo?"mtp":"dflash",vision:true,visionOnCpu:!turbo,ctx:65536,budgetMiB:null,revision:"test",temperature:1,amdLinux:false,
    streamingApp:null,streamerActive:false,streamer:false,streamerFallback:null,streamerFiles:false,cudaGraphs:false,glimmerReady:false});
  const used = readFileSync(join(home, turbo?"ds4-server.log":"llama-server.log"),"utf8");
  console.log(engine.engineStatus().ctx, engine.engineStatus().error);
  if (!engine.isReady() || !(turbo ? used.includes("DS4_M5_PREFILL_CHUNK=2048") && used.includes("cache-experts 6000") : used.includes("glimmer-72a7e38-sm89"))) throw Error("unexpected runtime");
  const chat=async body=>{
    const r=await fetch("http://127.0.0.1:18191/v1/chat/completions",{
      method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+engine.engineKey()},
      body:JSON.stringify({model:model.id,temperature:0,reasoning_effort:"low",max_tokens:1024,...body})});
    if(!r.ok) throw Error(await r.text());
    const data=await r.json();
    console.log(data.usage, data.choices[0].finish_reason);
    return data.choices[0].message;
  };
  const messages=[{role:"user",content:"Compute 17 times 23. Reply with the integer only."}];
  const first=await chat({messages});
  console.log(first.content);
  if(!first.content.includes("391")) throw Error("math");
  const next=await chat({messages:[...messages,first,{role:"user",content:"Add 9 to that result. Reply with the integer only."}]});
  console.log(next.content);
  if(!next.content.includes("400")) throw Error("history");
  if (!turbo) {
  const tool=await chat({messages:[{role:"user",content:"Please call get_weather with city Paris."}],
    tools:[{type:"function",function:{name:"get_weather",parameters:{type:"object",properties:{city:{type:"string"}},required:["city"]}}}]});
  console.log(tool.tool_calls);
  const fn=tool.tool_calls?.[0]?.function;
  if(fn?.name!=="get_weather" || JSON.parse(fn.arguments).city!=="Paris") throw Error("tool");
  }
} finally {
  await engine.stop();
}
