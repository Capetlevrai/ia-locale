"""Mistral 5 Nano on Windows. Run in an empty directory with the v2 runtime installed."""

import json
import os
import subprocess as sp
import sys
import threading
import time
from pathlib import Path

import requests

root = Path(os.environ["LOCALAPPDATA"]) / "CapetLocal"
runtime = root / "runtime/ortaria-win-v2"


def model(name):
    f = root / "models" / (name + ".gguf")
    return (
        f
        if f.exists()
        else Path(f.with_suffix(".gguf.path").read_text(encoding="utf-8-sig").strip())
    )


def bench(spec):
    llama = spec in ("base", "new")
    ctx, experts, chunk, depth = ("65536-0-512-0" if llama else spec).split("-")
    env = {k: v for k, v in os.environ.items() if not k.startswith("DS4_")}
    env.update(
        DS4_CUDA_NO_Q8_F16_CACHE="1",
        DS4_CUDA_END_STREAM_SYNC="1",
        DS4_CUDA_MODEL_COPY_CHUNK_MB="16",
        DS4_M5_SHADOW_SLOTS="0",
        DS4_M5_SEG_GRAPH="1",
        DS4_M5_ADAPT_TOTAL="1200",
        DS4_M5_PREFILL_CHUNK=chunk,
        DS4_M5_LONG_CHUNK=chunk,
        DS4_M5_MTP_DRAFT_VOCAB="98304",
        DS4_M5_RAM_TIER="1",
        DS4_M5_SSD_PIN="1",
        DS4_M5_SSD_CHUNK_KB="256",
        DS4_M5_SSD_THREADS="8",
        DS4_M5_VISION_CACHE_MB="0",
        DS4_M5_HOTLIST=str(runtime / "assets/hotlist.txt"),
    )
    cmd = [
        runtime / "ds4-server.exe",
        "--cuda",
        "-m",
        model("NemoChonk-Nano-95B-Q3K-GPTQ-Ortaria"),
        "--vision",
        model("mistral5-nano-vision-q8_0-Ortaria"),
        "-c",
        ctx,
        "--ssd-streaming",
        "--ssd-streaming-cache-experts",
        experts,
        "--mtp",
        "--mtp-draft",
        depth,
        "--host",
        "127.0.0.1",
        "--port",
        "8198",
    ]
    if llama:
        engine = (
            root / "runtime/b13494-cuda-12.4"
            if spec == "base"
            else Path("latest").resolve()
        )
        cmd = [
            engine / "llama-server.exe",
            "-m",
            model("NemoChonk-Nano-95B-A7B-Preview-Q3_K_M"),
            "--mmproj",
            model("mmproj-NemoChonk-Nano-95B-A7B-Preview-Q8_0"),
            "--chat-template-file",
            root / "templates/mistralai-NemoChonk.jinja",
        ] + [
            "--no-mmproj-offload",
            "--image-max-tokens",
            "1024",
            "-fa",
            "on",
            "-ctk",
            "q8_0",
            "-ctv",
            "q8_0",
            "-np",
            "1",
            "-b",
            "2048",
            "-ub",
            "512",
            "--load-mode",
            "mmap",
            "--ctx-checkpoints",
            "4",
            "--cache-ram",
            "0",
            "-t",
            "8",
            "--jinja",
            "--reasoning",
            "on",
            "--reasoning-format",
            "auto",
            "--fit",
            "on",
            "--fit-target",
            "1536",
            "-c",
            "65536",
            "--host",
            "127.0.0.1",
            "--port",
            "8198",
        ]
        spec = "m5-" + spec
    url = "http://127.0.0.1:8198/v1/"
    start = time.monotonic()
    with open(spec + ".log", "w") as log:
        p = sp.Popen(
            cmd,
            env=env,
            stdout=log,
            stderr=log,
            cwd=Path(cmd[0]).parent,
            creationflags=sp.BELOW_NORMAL_PRIORITY_CLASS,
        )
        timer = threading.Timer(300, p.kill)
        timer.start()
        try:
            while p.poll() is None:
                try:
                    if requests.get(url + "models", timeout=1).ok:
                        break
                except requests.RequestException:
                    pass
                time.sleep(0.2)
            if p.poll() is not None:
                raise RuntimeError(spec + ".log")
            print(spec, "loaded", round(time.monotonic() - start, 2), flush=True)
            doc = "\n".join(
                f"Item {i}: colour blue, quantity {(i * 73) % 101}." for i in range(520)
            )
            for i, q in enumerate(
                [
                    "Reply with the number 391 only.",
                    "Write a Python function merge_intervals with ten unit tests.",
                    "Raconte une histoire en 500 mots sur le port de Marseille.",
                    "Write a TypeScript debounce with cancel and flush and five tests.",
                    doc + "\nReturn the quantity of item 217 as a number only.",
                ]
            ):
                start = time.monotonic()
                r = requests.post(
                    url + "chat/completions",
                    json={
                        "model": "local",
                        "messages": [{"role": "user", "content": q}],
                        "temperature": 0,
                        "max_tokens": 256,
                        "reasoning_effort": "low",
                    },
                    timeout=100,
                )
                r.raise_for_status()
                dt = time.monotonic() - start
                obj = r.json()
                n = obj["usage"]["completion_tokens"]
                free = sp.check_output(
                    [
                        "nvidia-smi",
                        "--query-gpu=memory.free",
                        "--format=csv,noheader,nounits",
                    ],
                    text=True,
                ).strip()
                print(
                    spec,
                    i,
                    obj["usage"]["prompt_tokens"],
                    n,
                    round(dt, 2),
                    round(n / dt, 1),
                    free,
                    repr(obj["choices"][0]["message"]["content"][:40]),
                    flush=True,
                )
                with open(spec + ".jsonl", "w" if i == 0 else "a") as out:
                    print(
                        json.dumps({"elapsed": dt, "free": free, "result": obj}),
                        file=out,
                    )
            if llama:
                return
            for effort in ("low", "none", "none", "low"):
                start = time.monotonic()
                first = None
                visible = ""
                with requests.post(
                    url + "chat/completions",
                    json={
                        "model": "local",
                        "messages": [
                            {
                                "role": "user",
                                "content": "Write a TypeScript debounce function with cancel. Return code only.",
                            }
                        ],
                        "stream": True,
                        "temperature": 0,
                        "max_tokens": 1024,
                        "reasoning_effort": effort,
                    },
                    stream=True,
                    timeout=100,
                ) as r:
                    r.raise_for_status()
                    for raw in r.iter_lines(chunk_size=1):
                        if not raw.startswith(b"data: ") or raw == b"data: [DONE]":
                            continue
                        choices = json.loads(raw[6:]).get("choices", [])
                        if not choices:
                            continue
                        text = choices[0]["delta"].get("content") or ""
                        if text.strip() and first is None:
                            first = round(time.monotonic() - start, 3)
                        visible += text
                print(
                    effort,
                    "first",
                    first,
                    "total",
                    round(time.monotonic() - start, 3),
                    "chars",
                    len(visible),
                    "debounce" in visible.lower() and "cancel" in visible.lower(),
                    flush=True,
                )
        finally:
            timer.cancel()
            p.kill()
            p.wait()


for spec in sys.argv[1:]:
    bench(spec)
