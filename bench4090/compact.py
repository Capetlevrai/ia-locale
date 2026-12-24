import os
import subprocess as sp
import sys
import threading
import time
from pathlib import Path

from tokenizers import Tokenizer

# Strata Compact is a different quantization. Compare service time only.
d = Path(sys.argv[1])
tokenizer = Tokenizer.from_file(str(d / "tokenizer.json"))
doc = "\n".join(
    f"Item {i}: colour blue, quantity {(i * 73) % 101}." for i in range(520)
)
qs = [
    "Reply with the number 391 only.",
    "Write a Python function merge_intervals with ten unit tests.",
    "Raconte une histoire en 500 mots sur le port de Marseille.",
    "Write a TypeScript debounce with cancel and flush and five tests.",
    doc + "\nReturn the quantity of item 217 as a number only.",
]
cmd = [
    Path("strata-nemochonk.exe").resolve(),
    "serve",
    "--model",
    d / "NemoChonk-Nano-95B-A7B-Compact.strata",
    "--ram-gib",
    "12",
    "--vram-gib",
    "22",
    "--ctx",
    sys.argv[2] if len(sys.argv) > 2 else "8192",
    "--prefix-cache",
    "0",
    "--spec",
    "1",
    "--dmtp5",
    d / "NemoChonk-Nano-95B-A7B-DMTP5.strata",
]
start = time.monotonic()
with open("compact-" + cmd[9] + ".log", "w") as log:
    p = sp.Popen(
        cmd,
        stdin=sp.PIPE,
        stdout=sp.PIPE,
        stderr=log,
        text=True,
        env=dict(os.environ, NCX_TMAX="512", NCX_RAM_KEEP_GIB="3", NCX_SPEC_MTP="1"),
    )
    timer = threading.Timer(240, p.kill)
    timer.start()

    def read():
        line = p.stdout.readline()
        if not line or line.startswith("ERR"):
            raise RuntimeError(line or "compact.log")
        return line

    try:
        while not read().startswith("READY"):
            pass
        print("loaded", time.monotonic() - start, flush=True)
        for i, q in enumerate(qs):
            ids = [1, 3] + tokenizer.encode(q, add_special_tokens=False).ids + [4]
            start = time.monotonic()
            p.stdin.write("GEN 256 temperature=0 " + ",".join(map(str, ids)) + "\n")
            p.stdin.flush()
            out = []
            while True:
                line = read()
                if line.startswith("T "):
                    out.append(int(line.split()[1]))
                if line.startswith("DONE "):
                    break
            dt = time.monotonic() - start
            print(
                i,
                line.strip(),
                round(dt, 2),
                round(len(out) / dt, 1),
                ascii(tokenizer.decode(out, skip_special_tokens=False)[-85:]),
                flush=True,
            )
    finally:
        timer.cancel()
        p.kill()
        p.wait()
