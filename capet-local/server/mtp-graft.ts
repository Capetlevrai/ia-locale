import { createHash } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, existsSync, openSync, readSync, statSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { Progress } from "../shared/rpc";
import type { HfFile } from "./catalog";
import { hfUrl } from "./download";

export interface GgufMtpSlice {
  headerEnd: number;
  lo: number;
  hi: number;
}

const GGUF_FIXED: Record<number, number> = {
  0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8,
};

/**
 * Parse a GGUF header (first 32 MiB) to locate the contiguous `blk.40.*` MTP tensor slice.
 * Mirrors Unsloth's official `MTP/graft_mtp.py`.
 */
export function parseGgufMtpSlice(filePath: string, fileSize: number): GgufMtpSlice {
  const headLen = Math.min(fileSize, 32 * 1024 * 1024);
  const buf = Buffer.allocUnsafe(headLen);
  const fd = openSync(filePath, "r");
  let bytesRead = 0;
  try {
    while (bytesRead < headLen) {
      const n = readSync(fd, buf, bytesRead, headLen - bytesRead, bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    closeSync(fd);
  }
  if (bytesRead < 24 || buf.toString("ascii", 0, 4) !== "GGUF") {
    throw new Error("En-tête GGUF invalide");
  }

  const readU64 = (offset: number): number => Number(buf.readBigUInt64LE(offset));

  const skipVal = (p: number, t: number): number => {
    const fixed = GGUF_FIXED[t];
    if (fixed !== undefined) return p + fixed;
    if (t === 8) return p + 8 + readU64(p);
    if (t === 9) {
      const et = buf.readUInt32LE(p);
      const count = readU64(p + 4);
      let cur = p + 12;
      const ef = GGUF_FIXED[et];
      if (ef !== undefined) return cur + count * ef;
      for (let i = 0; i < count; i++) cur = skipVal(cur, et);
      return cur;
    }
    throw new Error(`Type GGUF inconnu (${t})`);
  };

  const nTensors = readU64(8);
  const nKv = readU64(16);
  let p = 24;
  let align = 32;

  for (let i = 0; i < nKv; i++) {
    const kl = readU64(p);
    const key = buf.toString("utf8", p + 8, p + 8 + kl);
    const t = buf.readUInt32LE(p + 8 + kl);
    p += 12 + kl;
    if (key === "general.alignment") align = buf.readUInt32LE(p);
    p = skipVal(p, t);
  }

  const offs: { offset: number; mtp: boolean }[] = [];
  for (let i = 0; i < nTensors; i++) {
    const nl = readU64(p);
    const name = buf.toString("utf8", p + 8, p + 8 + nl);
    p += 8 + nl;
    const nd = buf.readUInt32LE(p);
    p += 8 + 8 * nd;
    const offset = readU64(p);
    p += 8;
    offs.push({ offset, mtp: name.startsWith("blk.40.") });
  }

  offs.sort((a, b) => a.offset - b.offset);
  const mtpIndices = offs.reduce<number[]>((acc, item, idx) => {
    if (item.mtp) acc.push(idx);
    return acc;
  }, []);
  if (mtpIndices.length === 0) throw new Error("Aucune couche MTP (blk.40.*) dans ce fichier");

  const rem = p % align;
  const dataStart = rem === 0 ? p : p + (align - rem);
  const first = mtpIndices[0];
  const last = mtpIndices[mtpIndices.length - 1];
  const lo = dataStart + offs[first].offset;
  const hi = last + 1 < offs.length ? dataStart + offs[last + 1].offset : fileSize;
  return { headerEnd: p, lo, hi };
}

export type MtpState = "old" | "new" | "unknown" | "checking";

interface CacheEntry {
  size: number;
  mtimeMs: number;
  state: MtpState;
}

const probeCache = new Map<string, CacheEntry>();
const probing = new Set<string>();

async function hashSlice(filePath: string, start: number, endExclusive: number, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(filePath, { start, end: endExclusive - 1, highWaterMark: 4 * 1024 * 1024 }), hash, { signal });
  return hash.digest("hex");
}

/**
 * Non-blocking MTP status check for `buildStatus()`. Hashes only the ~0.5 GB `blk.40.*`
 * slice asynchronously once per `(dest, size, mtimeMs)` and caches the result.
 */
export function probeMtpState(file: HfFile, dest: string): MtpState {
  const patch = file.mtpPatch;
  if (!patch || !existsSync(dest)) return "unknown";
  let st;
  try {
    st = statSync(dest);
  } catch {
    return "unknown";
  }
  if (st.size !== file.size) return "unknown";

  const cached = probeCache.get(dest);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) return cached.state;
  if (probing.has(dest)) return "checking";

  probing.add(dest);
  void (async () => {
    try {
      const { lo, hi } = parseGgufMtpSlice(dest, st.size);
      const digest = await hashSlice(dest, lo, hi);
      const state: MtpState =
        digest === patch.newMtpSha256 ? "new" : digest === patch.oldMtpSha256 ? "old" : "unknown";
      probeCache.set(dest, { size: st.size, mtimeMs: st.mtimeMs, state });
    } catch {
      probeCache.set(dest, { size: st.size, mtimeMs: st.mtimeMs, state: "unknown" });
    } finally {
      probing.delete(dest);
    }
  })();
  return "checking";
}

interface PatchJob {
  progress: Progress;
  abort: AbortController;
  promise: Promise<void>;
  dest: string;
}

const patchJobs = new Map<string, PatchJob>();

export function mtpPatchProgress(key: string): Progress | null {
  return patchJobs.get(key)?.progress ?? null;
}

export function isMtpPatchRunning(key: string): boolean {
  return patchJobs.get(key)?.progress.state === "running";
}

export function cancelMtpPatch(key: string): void {
  patchJobs.get(key)?.abort.abort();
}

async function fetchExactRange(url: string, start: number, endExclusive: number, signal: AbortSignal): Promise<Buffer> {
  const res = await fetch(url, {
    headers: { Range: `bytes=${start}-${endExclusive - 1}`, "Accept-Encoding": "identity" },
    redirect: "follow",
    signal,
  });
  if (res.status !== 206) throw new Error(`Le serveur n'a pas honoré la plage d'octets (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== endExclusive - start) {
    throw new Error(`Plage incomplète (${buf.length} / ${endExclusive - start} octets)`);
  }
  return buf;
}

async function downloadRangeToFile(
  url: string,
  destPart: string,
  lo: number,
  hi: number,
  signal: AbortSignal,
  onProgress: (done: number) => void,
): Promise<void> {
  const expected = hi - lo;
  const maxRetries = 6;
  for (let attempt = 1; ; attempt++) {
    try {
      let offset = existsSync(destPart) ? statSync(destPart).size : 0;
      if (offset > expected) {
        unlinkSync(destPart);
        offset = 0;
      }
      if (offset === expected) {
        onProgress(expected);
        return;
      }
      const res = await fetch(url, {
        headers: { Range: `bytes=${lo + offset}-${hi - 1}`, "Accept-Encoding": "identity" },
        redirect: "follow",
        signal,
      });
      if (res.status !== 206 || !res.body) {
        throw new Error(`Téléchargement du patch MTP impossible (HTTP ${res.status})`);
      }
      let written = offset;
      onProgress(written);
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          written += chunk.length;
          onProgress(written);
          cb(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(res.body as unknown as WebReadableStream),
        counter,
        createWriteStream(destPart, { flags: offset > 0 ? "a" : "w" }),
        { signal },
      );
      if (statSync(destPart).size !== expected) {
        throw new Error("Téléchargement du patch MTP incomplet");
      }
      return;
    } catch (error) {
      if (signal.aborted || attempt >= maxRetries) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 3_000 * attempt)));
      if (signal.aborted) throw error;
    }
  }
}

/**
 * Verify full-file SHA-256 before and after grafting without modifying `dest` yet.
 * Returns "already_new" if `dest` already matches `file.sha256`, or "ready" if safe to patch.
 */
async function verifyFullHashes(
  dest: string,
  patchFile: string,
  lo: number,
  hi: number,
  size: number,
  oldSha256: string,
  newSha256: string,
  signal: AbortSignal,
): Promise<"already_new" | "ready"> {
  const hashOld = createHash("sha256");
  const hashNew = createHash("sha256");

  const feedBoth = async (start: number, endExclusive: number) => {
    if (endExclusive <= start) return;
    for await (const chunk of createReadStream(dest, { start, end: endExclusive - 1, highWaterMark: 4 * 1024 * 1024 })) {
      if (signal.aborted) throw new Error("Annulé");
      hashOld.update(chunk as Buffer);
      hashNew.update(chunk as Buffer);
    }
  };

  await feedBoth(0, lo);
  for await (const chunk of createReadStream(dest, { start: lo, end: hi - 1, highWaterMark: 4 * 1024 * 1024 })) {
    if (signal.aborted) throw new Error("Annulé");
    hashOld.update(chunk as Buffer);
  }
  for await (const chunk of createReadStream(patchFile, { highWaterMark: 4 * 1024 * 1024 })) {
    if (signal.aborted) throw new Error("Annulé");
    hashNew.update(chunk as Buffer);
  }
  await feedBoth(hi, size);

  const gotOld = hashOld.digest("hex");
  const gotNew = hashNew.digest("hex");
  if (gotOld === newSha256) return "already_new";
  if (gotOld !== oldSha256 || gotNew !== newSha256) {
    throw new Error("Vérification SHA-256 échouée : fichier non modifié");
  }
  return "ready";
}

/**
 * Patch the MTP layer (`blk.40.*`) of an existing Unsloth Qwen4 GGUF in place.
 * Downloads only ~0.5–0.6 GB, verifies header + old/new full-file SHA-256 before writing,
 * and checks read-back SHA-256 after fsync.
 */
export function startMtpPatchJob(
  key: string,
  label: string,
  file: HfFile,
  dest: string,
  beforeWrite?: () => Promise<void>,
): Promise<void> {
  const existing = patchJobs.get(key);
  if (existing?.progress.state === "running") return existing.promise;

  // Share the same job across catalog profiles pointing to the exact same GGUF (e.g. 16 Go & 8-10 Go).
  const sharing = [...patchJobs.values()].find((job) => job.progress.state === "running" && job.dest === dest);
  if (sharing) {
    patchJobs.set(key, sharing);
    return sharing.promise;
  }

  const patch = file.mtpPatch;
  if (!patch) return Promise.resolve();

  const progress: Progress = { label, done: 0, total: patch.patchBytes, state: "running" };
  const abort = new AbortController();
  const partPath = `${dest}.mtp.part`;

  const promise = (async () => {
    try {
      if (!existsSync(dest)) throw new Error("Fichier modèle introuvable sur le disque");
      const size = statSync(dest).size;
      if (size !== file.size) throw new Error("Taille de fichier inattendue : retélécharge le modèle");

      const { headerEnd, lo, hi } = parseGgufMtpSlice(dest, size);
      if (hi - lo !== patch.patchBytes) throw new Error("Structure MTP inattendue dans le fichier GGUF");

      const url = hfUrl(file);
      // 1. Confirm header matches Hugging Face byte-for-byte.
      const remoteHead = await fetchExactRange(url, 0, headerEnd, abort.signal);
      const localHead = Buffer.allocUnsafe(headerEnd);
      const fd = openSync(dest, "r");
      try {
        let got = 0;
        while (got < headerEnd) {
          const n = readSync(fd, localHead, got, headerEnd - got, got);
          if (n <= 0) break;
          got += n;
        }
      } finally {
        closeSync(fd);
      }
      if (!remoteHead.equals(localHead)) {
        throw new Error("En-tête différent de Hugging Face : retélécharge ce modèle");
      }

      // 2. Download only the updated blk.40.* slice.
      await downloadRangeToFile(url, partPath, lo, hi, abort.signal, (done) => {
        progress.done = done;
      });

      const partSha = await hashSlice(partPath, 0, patch.patchBytes, abort.signal);
      if (partSha !== patch.newMtpSha256) {
        unlinkSync(partPath);
        throw new Error("Patch MTP abîmé (SHA-256 différent) : relance la mise à jour");
      }

      // 3. Verify full-file SHA-256 before writing a single byte.
      const status = await verifyFullHashes(dest, partPath, lo, hi, size, patch.oldSha256, file.sha256, abort.signal);
      if (status === "already_new") {
        if (existsSync(partPath)) unlinkSync(partPath);
        const st = statSync(dest);
        probeCache.set(dest, { size: st.size, mtimeMs: st.mtimeMs, state: "new" });
        progress.done = progress.total;
        progress.state = "done";
        return;
      }

      // 4. Stop the engine if it maps this file, then write in place and fsync.
      if (beforeWrite) await beforeWrite();
      const fh = await open(dest, "r+");
      try {
        let pos = lo;
        for await (const chunk of createReadStream(partPath, { highWaterMark: 4 * 1024 * 1024 })) {
          const buf = chunk as Buffer;
          let off = 0;
          while (off < buf.length) {
            const { bytesWritten } = await fh.write(buf, off, buf.length - off, pos);
            off += bytesWritten;
            pos += bytesWritten;
          }
        }
        await fh.sync();
      } finally {
        await fh.close();
      }
      if (existsSync(partPath)) unlinkSync(partPath);

      // 5. Read-back verification of the written MTP slice.
      const readBackSha = await hashSlice(dest, lo, hi, abort.signal);
      if (readBackSha !== patch.newMtpSha256) {
        throw new Error("Vérification après écriture échouée : retélécharge le modèle");
      }

      const st = statSync(dest);
      probeCache.set(dest, { size: st.size, mtimeMs: st.mtimeMs, state: "new" });
      progress.done = progress.total;
      progress.state = "done";
    } catch (error) {
      progress.state = "error";
      progress.error = abort.signal.aborted ? "Annulé" : error instanceof Error ? error.message : String(error);
    }
  })();

  patchJobs.set(key, { progress, abort, promise, dest });
  return promise;
}
