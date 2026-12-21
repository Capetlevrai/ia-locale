# Comparatif des moteurs d'inférence — Mistral 5 (`NemoChonk-Nano-95B-A7B`)

Dernière mise à jour : **2026-12-21**  
Référence matérielle et reproductible pour comparer les moteurs d'inférence sur notre machine de test et guider les futures comparaisons automatisées par IA.

---

## 1. Machine de référence & contraintes système

| Composant | Spécification |
|---|---|
| **GPU** | NVIDIA GeForce **RTX 4090** — 24 Go VRAM (24 564 MiB), Ada Lovelace (`sm_89`), 450 W |
| **Pilote NVIDIA / CUDA** | Pilote `621.01`, CUDA UMD `13.5` (Toolkit CUDA `13.1` + VS 2022 BuildTools installés) |
| **CPU** | AMD **Ryzen 7 9800X3D** (8 cœurs / 16 threads, AVX2 / F16C / AVX-512) |
| **RAM** | **32 Go** DDR5 |
| **OS** | **Windows 11 x64** (WDDM) + WSL2 (`Ubuntu-24.04`, plafonné à 20 Go RAM) |
| **Stockage modèles** | SSD NVMe `D:\MUSE-Nemo-4090\` |

### Contrainte critique Windows WDDM à connaître pour tout moteur hybride 95B

Sous Windows 11 (WDDM), le noyau limite la mémoire hôte épinglée (`cudaHostAlloc` / `cudaMallocHost`) à **~50 % de la RAM physique**, soit **~14,5 à 16 Go** sur un PC 32 Go RAM.

- Un modèle Mistral 5 Nano 95B pèse **44 à 57 Go** (28 couches MoE × 512 experts = 14 336 experts + couches MTP).
- Tout moteur qui tente d'épingler tous les experts hors-VRAM en `cudaHostAlloc` échoue en OOM sur 32 Go RAM Windows (constaté sur Strata auto, Ortaria Linux brut, et WSL2).
- Les moteurs qui fonctionnent bien sur cette machine combinent **cache VRAM dynamique (20–23 Go)** + **tranche RAM épinglée DMA (12–14,5 Go)** + **RAM paginée / lecture SSD NVMe asynchrone**.

---

## 2. Protocole de benchmark standardisé

Toute mesure marquée **mesuré ici** utilise le banc `bench.py` (`temperature=0`, `reasoning_effort=low`, `ctx=8192`, 1 warmup + 3 passes de 256 tokens, zéro autre processus GPU ou téléchargement concurrent) :

1. **Vitesse** (médiane sur 3 passes) :
   - `csv` : génération de code/données structurées CSV + **TTFT** (délai avant le 1er token).
   - `story` : rédaction en français.
   - `copy` : recopie/édition structurée (mesure l'efficacité du lookup / MTP).
   - `recall` : rappel exact sur 180 balises dans le contexte (temps total).
2. **Qualité** (6 contrôles déterministes) : `calc`, `sort`, `call` (appel d'outil), `python`, `fr`, `recall`.
3. **Vision** (pour les moteurs qui la supportent) : envoi d'une image réelle via l'API OpenAI `/v1/chat/completions`, vérification de l'exactitude de la description, du temps d'encodage et du surcoût VRAM.

---

## 3. Tableau comparatif global (RTX 4090 24 Go + 32 Go RAM, Windows 11)

| Moteur & Configuration | Format / Quant | Vision | Spéculatif | CSV (tok/s) | TTFT CSV | Story FR (tok/s) | Copy (tok/s) | Recall 180 | Qualité | VRAM / RAM | Source |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---|---|
| **Ortaria natif Windows CUDA (`ds4-server.exe` opt)** | GGUF `Q3K-GPTQ` (45,68 Go) | Non | MTP-2 | **99,2** | **0,61 s** | **101,8** | **127,2** | 2,77 s | 5/6 strict *(6/6 val.)* | 23,0 / 22,0 Go | **mesuré ici** |
| **NInfer-all `2026-12-21.5`** *(Windows CUDA 13.4)* | `.ninfer` v4 **MXFP4** (56,91 Go) | **Oui (Pixtral overlay, 0,1 Go VRAM)** | **MTP-2 + Lookup 8-gram** | *en cours* | *en cours* | *en cours* | *en cours* | *en cours* | *en cours* | *en cours* | **en cours** *(doc 4090 Linux : 101,9–119,7 RAM / 70,9 disque)* |
| **Strata 0.1.88 (v0.2.36) + Lookup** | `.strata` Compact | Non testée | Lookup | 56,8 | 1,08 s | 57,8 | 73,9 | **2,39 s** | **6/6** | 20,6 / 14 Go pinned | **mesuré ici** |
| **Strata 0.1.88 (v0.2.36) Plain** | `.strata` Compact | Non testée | Aucun | 55,1 | 1,09 s | 55,9 | 71,8 | 2,41 s | **6/6** | 20,6 / 14 Go pinned | **mesuré ici** |
| **llama.cpp `b13494`** (`AtomicChat`) | GGUF `Q3_K_M` (44,3 Go) | **Oui (`mmproj-Q8_0` CPU, 0 Mo VRAM)** | Aucun *(MTP plus lent en attente PR #35025)* | 56,7 | 0,73 s | 56,9 | 56,6 | 5,41 s | 5/6 strict *(6/6 val.)* | 22,5 / 21,7 Go | **mesuré ici** |
| **Strata 0.1.88 + DMTP-5 (512/512)** | `.strata` Compact + DMTP-5 | Non testée | DMTP-5 + Lookup | 39,7 | 2,50 s | 34,4 | 42,6 | 2,66 s | **6/6** | 21,2 / 14 Go pinned | **mesuré ici** |
| **Ortaria WSL2** (`NemoChonk-3090`) | GGUF `Q3K-GPTQ` (45,68 Go) | Non | MTP-2 | 14,8 | 4,02 s | 14,6 | 22,2 | 17,54 s | 5/6 | 23,2 / 21,5 Go | **mesuré ici** *(abandonné)* |

---

## 4. Fiche technique : Ortaria (`ds4-server`)

- **Dépôt source** : [OrtariaCore/NemoChonk-3090](https://github.com/OrtariaCore/NemoChonk-3090) (fork CUDA spécialisé MoE + SSD/RAM streaming).
- **Modèle utilisé** : [OrtariaCore/NemoChonk-Nano-95B-Q3K-GPTQ-GGUF](https://huggingface.co/OrtariaCore/NemoChonk-Nano-95B-Q3K-GPTQ-GGUF) — fichier `nano-q8d-q3k-opt.gguf` (**45,68 Go**, Q3_K GPTQ pour les experts + Q8 pour les couches denses) + `assets/hotlist.txt` (11 525 experts les plus sollicités).
- **API** : serveur HTTP compatible OpenAI (`/v1/chat/completions`, `/health`), binaire autonome `ds4-server.exe` (aucune dépendance Python).

### Pourquoi un portage natif Windows CUDA (`sm_89`) ?

Sous WSL2, les transferts DMA PCIe épinglés subissent le surcoût WDDM/Hyper-V et la RAM plafonnée à 20 Go, faisant chuter le débit à **14,8 tok/s** (et 99 s de chargement). Notre portage natif Windows (`D:\MUSE-Nemo-4090\ortaria-win\`) corrige tous les verrous Win32 :

1. **Compatibilité POSIX/Win32 (`ds4_win32_compat.h`)** : `off_t`/`_stat64` 64 bits, `_O_BINARY`, primitives `pthread` sur `SRWLOCK`/`CONDITION_VARIABLE`/`INIT_ONCE`, `mmap`/`munmap`, Winsock2, atomiques MSVC 1/2/4/8 octets.
2. **Lecture SSD vraiment parallèle (`FILE_FLAG_OVERLAPPED`)** : `_open()` sur Windows sérialisait les 8 threads `pread()`. Le passage par `ReOpenFile(..., FILE_FLAG_OVERLAPPED)` + événement `OVERLAPPED` par thread divise par deux le chargement à froid des 14 896 experts (**17,2–20,2 s** au lieu de 34,2 s en synchrone et 99 s sous WSL2).
3. **Gestion du plafond WDDM 50 % (`ds4.c`)** : `6 700` experts en VRAM (~23,0 Go), **44 chunks épinglés `cudaHostAlloc`** (~14,5 Go, avec réserve de 2 chunks ~640 Mio pour les buffers de travail) et **21 chunks `VirtualAlloc` paginés** (~6,5 Go) pour les experts les plus froids. Les **11 525 experts de `hotlist.txt`** tiennent intégralement en VRAM + RAM DMA épinglée → **0 lecture disque en inférence**.
4. **Compilation reproductible (`build_win_cuda.ps1`)** : VS 2022 BuildTools (`vcvars64.bat`, évite le crash `cudafe++` de MSVC 19.51/VS 18) + CUDA 13.1 `nvcc -allow-unsupported-compiler -arch=sm_89 -O3 --use_fast_math -std=c++17 -Xcompiler "/O2 /arch:AVX2"`.

### Commande optimale vérifiée (Windows 11, RTX 4090 24 Go / 32 Go RAM)

```powershell
$env:DS4_M5_RAM_TIER = "1"
$env:DS4_M5_HOTLIST = "D:\MUSE-Nemo-4090\ortaria-win\assets\hotlist.txt"
$env:DS4_M5_SHADOW_SLOTS = "0"

D:\MUSE-Nemo-4090\ortaria-win\ds4-server.exe `
  -m D:\MUSE-Nemo-4090\nano-q8d-q3k-opt.gguf `
  --host 127.0.0.1 --port 8191 `
  -c 8192 `
  --ssd-streaming-cache-experts 6700 `
  --mtp --mtp-draft 2
```

### Forces et limites d'Ortaria

- **Forces** : vitesse record en génération pure sur 24 Go VRAM (`99,2–127,2 tok/s`), binaire C/CUDA autonome léger, zéro Python, MTP-2 très rentable (+75 % vs `llama.cpp` et `Strata Lookup`).
- **Limites** :
  - **Pas de vision Mistral 5** (pas de projecteur Pixtral intégré).
  - **Quantification Q3_K-GPTQ** (plus compressée que MXFP4 natif).
  - Nécessite notre portage Windows maintenu à part (l'upstream est Linux-first).

---

## 5. Fiche technique : NInfer-all (`iamwavecut/ninfer-all`)

- **Dépôt source** : [iamwavecut/ninfer-all](https://github.com/iamwavecut/ninfer-all) (licence Apache-2.0, C++/CUDA natif Linux & Windows, 638★, mises à jour quotidiennes).
- **Release Windows officielle testée** : `2026-12-21.5` — archive `ninfer-windows-x64-cuda13.4-sm75-80-86-89-120a-0d0e256d516f.7z.001` (769,7 Mo, cuBLAS CUDA 13.4 inclus, **aucune compilation ni CUDA Toolkit requis**, compatible pilotes ≥ 580 / notre 621.01).
- **Modèle tout-en-un (`.ninfer` v4)** :
  - Officiel : [WaveCut/NemoChonk-Nano-95B-A7B-Preview-MXFP4-NInfer-all](https://huggingface.co/WaveCut/NemoChonk-Nano-95B-A7B-Preview-MXFP4-NInfer-all) — `NemoChonk-Nano-95B-A7B-Preview-MXFP4-ninferall-v4.ninfer` (**56,91 Go**).
  - Contient **en un seul fichier** : experts routés en **MXFP4 natif** (fidélité supérieure au Q3_K), matrices denses en 12-bit/MXFP8, tokenizer Tekken v15, chat template v15 (outils + raisonnement + JSON Schema), **encodeur image Pixtral 30 couches (3,05 Go BF16)**, et **bloc MTP intégré** (tête brouillon `Q4_0` 0,42 Go).
  - **Non-censuré à la requête** : adaptateur LoRA [WaveCut/NemoChonk-Nano-95B-A7B-OpenUncensored-LoRA-NInfer-all](https://huggingface.co/WaveCut/NemoChonk-Nano-95B-A7B-OpenUncensored-LoRA-NInfer-all) chargeable via `--lora` et dosable par requête (`scale` 0 → 1) sans dupliquer les 57 Go du modèle !
- **APIs natives** : `ninfer-serve.exe` parle **OpenAI** (`/v1/chat/completions`, `/v1/responses`), **Anthropic** (`/v1/messages`) et **llama.cpp** (`/completion`) directement en C++, sans serveur Python intermédiaire.

### Architecture clé pour notre RTX 4090 24 Go + 32 Go RAM

1. **Vision Pixtral en mode `overlay` (`--vision --vision-residency overlay`)** :
   - Les 30 couches (3,05 Go BF16) restent en RAM hôte et traversent **deux slots GPU de 104 Mio** en double buffering ; seuls le patch embedding, le merger et le projecteur (**~0,1 Go VRAM**) restent résidents sur la RTX 4090 !
   - Permet d'avoir **la vision ET le cache d'experts maximal + MTP-2 en même temps** sur 24 Go VRAM.
2. **Placement hybride des experts (VRAM + RAM épinglée + RAM/disque + calcul CPU AVX2)** :
   - `--expert-residency host --expert-host-mib N` : plafonne la mémoire épinglée sous la limite WDDM Windows (~12–14 Go) ; le reste reste en RAM paginée ou lu sur le SSD NVMe via le cache de pages OS.
   - `--expert-residency disk` : lit les experts manquants directement depuis le SSD NVMe + page cache OS (faible empreinte RAM).
   - `--expert-dma-share auto` : calcule les misses d'experts en parallèle sur le **Ryzen 7 9800X3D (AVX2 + F16C)** bit-pour-bit à l'identique du GPU pendant que la RTX 4090 transfère les autres via PCIe !
   - Prêt dynamique des banques de transfert pour agrandir le cache VRAM (+20,5 % mesuré par le projet).
3. **Spéculatif natif combiné** :
   - `--spec mtp --draft-tokens 2` (2 brouillons MTP avec sauvegarde exacte des états récurrents GDP pour rollback sans repasse) **+ `--lookup-ngram 8`** (recherche de répétitions dans le contexte).
4. **Bonus écosystème `ia-locale`** :
   - NInfer-all supporte aussi **Muse Glimmer 1.5 30B (NVFP4 + image/vidéo + DFlash-2 + LoRA OpenUncensored)** et **Qwen4-35B-A3B** (annoncé jusqu'à `589,6 tok/s` médiane / `672,7 tok/s` pic sur RTX 4090).

### Chiffres annoncés par le projet (RTX 4090 450 W, Linux, MXFP4, `ctx=65536`)

| Placement experts | Prompt (tokens) | TTFT | Prefill (tok/s) | Decode sans MTP | Decode MTP-2 |
|---|---:|---:|---:|---:|---:|
| RAM (`host`) | 4 096 | 1,4 s | 2 910 | 101,9 tok/s | **119,7 tok/s** |
| RAM (`host`) | 64 000 | 7,8 s | **8 200** | 100,8 tok/s | **114,6 tok/s** |
| Disque (`disk`) | 4 096 | 1,9 s | 2 210 | 70,9 tok/s | — |
| Disque (`disk`) | 64 000 | 7,9 s | **8 150** | 72,4 tok/s | — |
| RAM (`host`) + AVX2 CPU (`auto`) | 223 (arithm.) | 0,84 s | 265 | — | **136,0 tok/s** |

### Commandes reproductibles prévues (Windows 11, RTX 4090 24 Go / 32 Go RAM)

```powershell
$bin = "D:\MUSE-Nemo-4090\ninfer-all\bin\ninfer-serve.exe"
$model = "D:\MUSE-Nemo-4090\ninfer-all\models\NemoChonk-Nano-95B-A7B-Preview-MXFP4-ninferall-v4.ninfer"

# Profil A : Hybride RAM épinglée plafonnée WDDM + cache VRAM auto + Vision overlay + MTP-2
& $bin $model `
  --host 127.0.0.1 --port 8192 `
  --expert-residency host --expert-host-mib 12288 `
  --expert-dma-share auto --expert-cpu-threads 12 `
  --max-context 8192 `
  --spec mtp --draft-tokens 2 --lookup-ngram 8 `
  --vision --vision-residency overlay

# Profil B : Disk residency (empreinte RAM minimale sur 32 Go) + Vision overlay + MTP-2
& $bin $model `
  --host 127.0.0.1 --port 8192 `
  --expert-residency disk `
  --expert-dma-share auto --expert-cpu-threads 12 `
  --max-context 8192 `
  --spec mtp --draft-tokens 2 --lookup-ngram 8 `
  --vision --vision-residency overlay
```

### Mesures locales RTX 4090 (Windows 11)

> **Statut au 2026-12-21** : téléchargement du binaire `2026-12-21.5` et de l'artefact MXFP4 `56,91 Go` en cours dans `D:\MUSE-Nemo-4090\ninfer-all\`. Cette section sera complétée avec nos chiffres vérifiés (`bench.py` + test Vision Pixtral) dès la fin du téléchargement et la libération du GPU.

---

## 6. Guide de décision rapide pour de futures comparaisons IA

Lorsqu'une IA est chargée de comparer ou re-tester ces moteurs sur ce PC :

1. **Vérifier l'état du GPU avant toute mesure** (`nvidia-smi`) : aucun autre `ds4-server.exe`, `ninfer-serve.exe` ou `llama-server.exe` ne doit occuper la VRAM.
2. **Toujours mesurer les 4 axes** : vitesse de décodage (`csv`/`story`/`copy`), **TTFT / prefill** (court et long contexte), **qualité** (6 contrôles `bench.py`), et **capacités** (vision, appels d'outils, raisonnement, non-censuré).
3. **Comparer à matériel identique** : sur 32 Go RAM Windows, vérifier explicitement que le moteur respecte le plafond WDDM `cudaHostAlloc` (~14,5 Go) sans pagination disque silencieuse ni crash OOM.
4. **Conserver les fichiers bruts `.jsonl`** dans `D:\MUSE-Nemo-4090\clean\` et reporter les médianes (jamais un pic isolé) dans le tableau de la section 3.
