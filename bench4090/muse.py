"""Run from the directory holding portable engines. Python 3 + requests."""

import json
import os
import subprocess as sp
import sys
import threading
import time
from pathlib import Path

import requests

root = Path(os.environ["LOCALAPPDATA"]) / "CapetLocal"
models = root / "models"
target = models / "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf"
draft = models / "dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf"
url = "http://127.0.0.1:8198"
clock = time.perf_counter
doc = "\n".join(
    f"Item {i}: colour blue, quantity {(i * 73) % 101}." for i in range(600)
)
prompts = [
    "What is 17 times 23? Reply with the integer only.",
    "Write Python merge_intervals with type hints and ten tests. Explain complexity.",
    "Raconte une histoire en 500 mots sur le port de Marseille.",
    "Write TypeScript debounce with cancel and flush and five Vitest tests.",
    doc + "\nWrite a Python parser that sums quantities by colour. Include ten tests.",
]
prompts = [
    "<|start|>system<|message|>You are a helpful assistant.<|eot|><|start|>user<|message|>"
    + s
    + "<|eot|><|start|>assistant to=user<|message|>"
    for s in prompts
]


def run(mode):
    env = os.environ.copy()
    strata = mode.startswith("strata")
    ort = mode == "ort"
    if strata:
        args = [
            Path("strata-glimmer.exe").resolve(),
            "--model",
            target,
            "--draft",
            draft,
            "--ctx",
            "65536",
            "--draft-k",
            mode[6:] or "15",
            "--serve",
        ]
    else:
        exe = (
            Path("build/bin")
            if ort
            else Path("latest")
            if mode.startswith("new")
            else root / "runtime/b13494-cuda-12.4"
        )
        args = [exe.resolve() / "llama-server.exe", "-m", target, "-md", draft] + (
            "--port 8198 --host 127.0.0.1 -ngl 99 -ngld 999 --fit off -c 65536 -b 2048 -ub "
            + ("512" if mode in ("base", "new") else "2048")
            + " -fa on -np 1 -t 8 --cache-ram 0 --load-mode none --spec-type draft-dflash2 --spec-draft-n-max 15"
        ).split()
        if ort:
            args += [
                "-ctk",
                "q4_1",
                "-ctv",
                "q4_1",
                "--cache-type-k-swa",
                "f16",
                "--cache-type-v-swa",
                "f16",
                "--lazy-mode",
                "off",
                "--no-context-shift",
            ]
            env.update(
                LLAMA_P11_L1="1",
                LLAMA_P11_L2="2",
                LLAMA_P11_L3="0",
                LLAMA_P11_L5="1",
                LLAMA_P11_FAST_TOPP="1",
                LLAMA_P12_R="0",
            )
        else:
            args += ["-ctk", "q8_0", "-ctv", "q8_0", "-ctkd", "q8_0", "-ctvd", "q8_0"]
        args += [
            "--mmproj",
            models / "mmproj-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
            "--no-mmproj-offload",
            "--image-max-tokens",
            "1024",
        ]
    start = clock()
    with open(mode + ".log", "w") as log:
        p = sp.Popen(
            args,
            stdin=sp.PIPE,
            stdout=sp.PIPE if strata else log,
            stderr=log,
            text=True,
            env=env,
        )
        timer = threading.Timer(210, p.kill)
        timer.start()

        def read():
            s = p.stdout.readline()
            if not s or s.startswith("ERR"):
                raise RuntimeError(s or mode + ".log")
            return s

        try:
            if strata:
                while not read().startswith("READY"):
                    pass
            else:
                while p.poll() is None:
                    try:
                        if requests.get(url + "/health", timeout=1).ok:
                            break
                    except requests.RequestException:
                        pass
                    time.sleep(0.15)
                if p.poll() is not None:
                    raise RuntimeError(mode + ".log")
            print(mode, "load", round(clock() - start, 2), flush=True)
            path = Path("ids.json")
            if mode == "base":
                ids = [
                    requests.post(
                        url + "/tokenize",
                        json={
                            "content": s,
                            "add_special": False,
                            "parse_special": True,
                        },
                        timeout=10,
                    ).json()["tokens"]
                    for s in prompts
                ]
                path.write_text(json.dumps(ids))
            cases = json.loads(path.read_text())
            assert 200022 in cases[0] and 200023 in cases[0]
            for i, ids in enumerate(cases):
                n = 256 if i else 32
                begin = clock()
                if strata:
                    p.stdin.write(
                        f"GEN {n} temperature=1 top_p=0.95 top_k=64 seed=42 ignore_eos=0 cache_prompt=0 "
                        + ",".join(map(str, ids))
                        + "\n"
                    )
                    p.stdin.flush()
                    tokens = []
                    while True:
                        line = read()
                        if line.startswith("T "):
                            tokens.append(int(line.split()[1]))
                        if line.startswith("DONE "):
                            break
                    _, count, plen, pp, dec = line.split()[:5]
                    print(line.strip(), len(tokens), flush=True)
                    assert int(plen) == len(ids)
                    n = int(count)
                    assert n > 0 and n == len(tokens)
                    pp, dec = float(pp), float(dec)
                else:
                    r = requests.post(
                        url + "/completion",
                        json={
                            "prompt": ids,
                            "n_predict": n,
                            "temperature": 1,
                            "top_p": 0.95,
                            "top_k": 64,
                            "min_p": 0,
                            "seed": 42,
                            "ignore_eos": False,
                            "cache_prompt": False,
                            "return_tokens": True,
                        },
                        timeout=90,
                    )
                    r.raise_for_status()
                    t = r.json()["timings"]
                    n = t["predicted_n"]
                    pp, dec = t["prompt_ms"], t["predicted_ms"]
                    tokens = r.json().get("tokens", [])
                assert i == 0 or n == 256, (mode, i, n)
                elapsed = clock() - begin
                free = sp.check_output(
                    [
                        "nvidia-smi",
                        "--query-gpu=memory.free",
                        "--format=csv,noheader,nounits",
                    ],
                    text=True,
                ).strip()
                print(
                    mode,
                    i,
                    len(ids),
                    round(pp),
                    round(n * 1000 / dec, 1),
                    round(n / elapsed, 1),
                    free,
                    len(set(tokens)),
                    flush=True,
                )
                with open(mode + ".jsonl", "w" if i == 0 else "a") as out:
                    print(
                        json.dumps(
                            {
                                "case": i,
                                "pp": pp,
                                "dec": dec,
                                "elapsed": elapsed,
                                "free": free,
                                "tokens": tokens,
                            }
                        ),
                        file=out,
                    )
        finally:
            timer.cancel()
            p.kill()
            p.wait()


for mode in sys.argv[1:]:
    run(mode)
