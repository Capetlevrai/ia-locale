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
| **Ortaria Turbo natif Windows CUDA (`ds4-server.exe` + DMA 30,9 Mio, 8K)** | GGUF `Q3K-GPTQ` (45,68 Go) | Non | MTP-2 | **105,8** | **0,61 s** | **107,9** | **134,5** | 2,77 s | 5/6 strict *(6/6 val.)* | 23,2 / 22,0 Go *(0 SSD)* | **mesuré ici** |
| **Ortaria Turbo natif Windows CUDA v2 (`ds4-server.exe`, 128K / 6 200 exp. + Vision CUDA)** | GGUF `Q3K-GPTQ` (45,68 Go) + `vision-q8_0` (1,66 Go) | **Oui (`--vision`, `CACHE_MB=0`, OCR 4,45 s)** | MTP-2 | **92,7** *(pic 97,8)* | **0,73 s** | **96,7** *(pic 97,8)* | **113,9** *(pic 117,5)* | 3,8 s | **OCR 100 % exact** | 22,8 Go *(1,35 Go VRAM libre)* | **mesuré ici** *(défaut `ia-locale` v2)* |
| **Ortaria Turbo natif Windows CUDA (`ds4-server.exe`, 128K / 6 200 exp., texte seul)** | GGUF `Q3K-GPTQ` (45,68 Go) | Non | MTP-2 | **94,0** | **0,71 s** | **97,7** | **120,8** | 3,73 s | 5/6 strict *(6/6 val., 84,8 tok/s à 112K)* | 22,6 / 22,5 Go *(0 SSD, 1,9 Go VRAM libre)* | **mesuré ici** |
| **Ortaria Turbo v2 — Mode OBS / Twitch `-6 Go VRAM` (128K / 4 000 exp. + Vision CUDA)** | GGUF `Q3K-GPTQ` + `vision-q8_0` | **Oui (`--vision`, `CACHE_MB=0`, OCR 9,79 s)** | MTP-2 | **61,2** *(55,2–61,2)* | 0,88 s | **64,8** *(60,9–64,8)* | **82,4** *(78,1–82,4)* | — | **OCR 100 % exact** | **17,6 Go VRAM (`6,58 Go` libres OBS)** | **mesuré ici** *(Budget VRAM 18 Go)* |
| **Ortaria Turbo natif Windows CUDA (`ds4-server.exe`, 128K / 5 900 exp.)** | GGUF `Q3K-GPTQ` (45,68 Go) | Non | MTP-2 | 90,2 | 0,75 s | 93,6 | 117,1 | 3,32 s | 5/6 strict *(6/6 val., 60K needle OK)* | 21,8 / 22,7 Go *(0 SSD, 2,4 Go VRAM libre)* | **mesuré ici** |
| **Ortaria natif Windows CUDA (`ds4-server.exe` opt v1)** | GGUF `Q3K-GPTQ` (45,68 Go) | Non | MTP-2 | 99,2 | 0,61 s | 101,8 | 127,2 | 2,77 s | 5/6 strict *(6/6 val.)* | 23,0 / 22,0 Go *(0 SSD)* | **mesuré ici** |
| **Strata 0.1.88 (v0.2.36) + Lookup** | `.strata` Compact | Non testée | Lookup | 56,8 | 1,08 s | 57,8 | 73,9 | **2,39 s** | **6/6** | 20,6 / 14 Go pinned | **mesuré ici** |
| **Strata 0.1.88 (v0.2.36) Plain** | `.strata` Compact | Non testée | Aucun | 55,1 | 1,09 s | 55,9 | 71,8 | 2,41 s | **6/6** | 20,6 / 14 Go pinned | **mesuré ici** |
| **llama.cpp `b13494`** (`AtomicChat`) | GGUF `Q3_K_M` (44,3 Go) | **Oui (`mmproj-Q8_0` CPU, 0 Mo VRAM)** | Aucun *(MTP plus lent en attente PR #35025)* | 56,7 | 0,73 s | 56,9 | 56,6 | 5,41 s | 5/6 strict *(6/6 val.)* | 22,5 / 21,7 Go | **mesuré ici** |
| **Strata 0.1.88 + DMTP-5 (512/512)** | `.strata` Compact + DMTP-5 | Non testée | DMTP-5 + Lookup | 39,7 | 2,50 s | 34,4 | 42,6 | 2,66 s | **6/6** | 21,2 / 14 Go pinned | **mesuré ici** |
| **Strata PR #10138** (`f2822383e`, `sm_89`) | `.strata` / GGUF `nemochonk` | Oui (`--mmproj` + `--vision-cpu`) | MTP + Lookup + CUDA Graphs | *bloqué RAM* | — | — | — | — | — | **69,2 Go RAM hôte** *(pagefile thrashing sur 32 Go RAM)* | **testé ici** *(requiert 64–96 Go RAM ; pas de `--ram-gib`)* |
| **NInfer-all `2026-12-21.5` Host (12 Go pinned + Vision)** | `.ninfer` v4 **MXFP4** (56,91 Go) | **Oui (Pixtral overlay, 208 Mio fen. GPU)** | **MTP-2 + Lookup 8** | 17,4 | 3,02 s | 19,5 | 25,5 | 7,26 s | **6/6 strict** | 23,4 Go / ~14,4 Go + SSD | **mesuré ici** *(bridé par 32 Go RAM : 26 Go experts sur SSD ; doc 64 Go+ RAM : 102–136 tok/s)* |
| **NInfer-all `2026-12-21.5` Disk + Vision** | `.ninfer` v4 **MXFP4** (56,91 Go) | **Oui (Pixtral overlay, 208 Mio fen. GPU)** | **MTP-2 + Lookup 8** | 14,6 | 3,54 s | 14,8 | 23,4 | 20,62 s | **6/6 strict** | 23,4 Go / 9,0 Go libre | **mesuré ici** |
| **Ortaria WSL2** (`NemoChonk-3090`) | GGUF `Q3K-GPTQ` (45,68 Go) | Non | MTP-2 | 14,8 | 4,02 s | 14,6 | 22,2 | 17,54 s | 5/6 | 23,2 / 21,5 Go | **mesuré ici** *(abandonné)* |
| **Basalt `v0.10.0`** *(Blackwell only, `sm_120`/`sm_121`)* | `.basalt` **MXFP4 + MXFP8** (55,15 Go) | **Oui (Pixtral `--vision dynamic`, 0 Go résident)** | **MTP (`--spec 4`) + Lookup 31 tok** | *N/A sur 4090* | *N/A* | *N/A* | *N/A* | *N/A* | *1M ctx validé* | RTX 5090 / 5060 Ti / DGX Spark | **doc projet** *(5090 : 268–447 tok/s ; 5060 Ti : 79–143 tok/s)* |

---

## 4. Fiche technique : Ortaria (`ds4-server`)

- **Dépôt source** : [OrtariaCore/NemoChonk-3090](https://github.com/OrtariaCore/NemoChonk-3090) (fork CUDA spécialisé MoE + SSD/RAM streaming).
- **Modèle utilisé** : [OrtariaCore/NemoChonk-Nano-95B-Q3K-GPTQ-GGUF](https://huggingface.co/OrtariaCore/NemoChonk-Nano-95B-Q3K-GPTQ-GGUF) — fichier `nano-q8d-q3k-opt.gguf` (**45,68 Go**, Q3_K GPTQ pour les experts + Q8 pour les couches denses) + `assets/hotlist.txt` (11 525 experts les plus sollicités).
- **API** : serveur HTTP compatible OpenAI (`/v1/chat/completions`, `/health`), binaire autonome `ds4-server.exe` (aucune dépendance Python).

### Pourquoi un portage natif Windows CUDA (`sm_89`) ?

Sous WSL2, les transferts DMA PCIe épinglés subissent le surcoût WDDM/Hyper-V et la RAM plafonnée à 20 Go, faisant chuter le débit à **14,8 tok/s** (et 99 s de chargement). Notre portage natif Windows (`D:\MUSE-Nemo-4090\ortaria-win\`) corrige tous les verrous Win32 :

1. **Compatibilité POSIX/Win32 (`ds4_win32_compat.h`)** : `off_t`/`_stat64` 64 bits, `_O_BINARY`, primitives `pthread` sur `SRWLOCK`/`CONDITION_VARIABLE`/`INIT_ONCE`, `mmap`/`munmap`, Winsock2, atomiques MSVC 1/2/4/8 octets.
2. **Lecture SSD vraiment parallèle (`FILE_FLAG_OVERLAPPED`)** : `_open()` sur Windows sérialisait les 8 threads `pread()`. Le passage par `ReOpenFile(..., FILE_FLAG_OVERLAPPED)` + événement `OVERLAPPED` par thread divise par deux le chargement à froid des 14 896 experts (**17,2–20,2 s** au lieu de 34,2 s en synchrone et 99 s sous WSL2).
3. **Gestion du plafond WDDM 50 % (`ds4.c`) + tampon DMA bidirectionnel 30,9 Mio** : `6 700` experts en VRAM (~23,2 Go), **44 chunks épinglés `cudaHostAlloc`** (~14,5 Go, avec réserve de 2 chunks ~640 Mio pour les buffers de travail) et **21 chunks `VirtualAlloc` paginés** (~6,5 Go) pour les experts les plus froids, transférés via un **tampon de staging DMA épinglé de 30,9 Mio** (`Mistral 5 Windows pageable expert staging: enabled`, +5,7 % à +6,9 % mesurés sans aucune perte de qualité). Les **11 525 experts de `hotlist.txt`** tiennent intégralement en VRAM + RAM DMA épinglée → **0 lecture disque en inférence**.
4. **Compilation reproductible (`build_win_cuda.ps1`)** : VS 2022 BuildTools (`vcvars64.bat`, évite le crash `cudafe++` de MSVC 19.51/VS 18) + CUDA 13.1 `nvcc -allow-unsupported-compiler -arch=sm_89 -O3 --use_fast_math -std=c++17 -Xcompiler "/O2 /arch:AVX2"`.

### Commande optimale vérifiée (`run_win_turbo.ps1`, Windows 11, RTX 4090 24 Go / 32 Go RAM)

```powershell
$env:DS4_CUDA_NO_Q8_F16_CACHE = "1"
$env:DS4_CUDA_END_STREAM_SYNC = "1"
$env:DS4_CUDA_MODEL_COPY_CHUNK_MB = "16"
$env:DS4_M5_RAM_TIER = "1"
$env:DS4_M5_HOTLIST = "D:\MUSE-Nemo-4090\ortaria-win\assets\hotlist.txt"
$env:DS4_M5_SHADOW_SLOTS = "0"
$env:DS4_M5_SEG_GRAPH = "1"
$env:DS4_M5_ADAPT_TOTAL = "1200"
$env:DS4_M5_PREFILL_CHUNK = "512"
$env:DS4_M5_LONG_CHUNK = "512"
$env:DS4_M5_MTP_DRAFT_VOCAB = "98304"

D:\MUSE-Nemo-4090\ortaria-win\ds4-server.exe --cuda `
  -m D:\MUSE-Nemo-4090\nano-q8d-q3k-opt.gguf `
  --host 127.0.0.1 --port 8191 `
  -c 8192 `
  --ssd-streaming --ssd-streaming-cache-experts 6700 `
  --mtp --mtp-draft 2
```

### Impact réel du contexte sur Ortaria Turbo (`8K` vs `128K`, mesuré le 2026-12-21)

Le cache KV FP8 + clés d'indexeur DSA de Mistral 5 est très compact (~`2,53 Gio` à 128K). Passer de `8K` à **`128K` (`×16` de contexte)** libère `500` slots d'experts en VRAM (`6 700` → `6 200`), pour un coût limité à **~9,4 % à 11,2 %** en décodage court — tout en gardant **`84,8 tok/s` même à `112 383` tokens remplis** :

| Profil Ortaria Turbo | Experts VRAM | VRAM utilisée | CSV (tok/s) | Story FR (tok/s) | Copy (tok/s) | Écart vs 8K | Prefill long | Décodage à 75K / 112K |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `8K` (`8 192` tok) | 6 700 | 23,2 Go | **105,8** | **107,9** | **134,5** | référence | — | — |
| `128K` (`131 072` tok) | 5 900 | 21,8 Go *(2,4 Go libre)* | 90,2 | 93,6 | 117,1 | -12,9 % à -14,8 % | 60K : `1 366 tok/s` (44 s, rappel exact) | — |
| **`128K` (`131 072` tok — défaut `ia-locale`)** | **6 200** | **22,6 Go** *(1,9 Go libre)* | **94,0** *(pic 97,1)* | **97,7** *(pic 100,6)* | **120,8** *(pic 125,4)* | **-9,4 % à -11,2 %** | 75K : `938 tok/s` (80 s) · 112K : `822 tok/s` (137 s) | **`84,4 tok/s` (75K) · `84,8 tok/s` (112K)** |

### Vision CUDA & Mode Budget VRAM OBS/Twitch (`ortaria-win-v2`, mesuré le 2026-12-21)

Upstream Ortaria (`0e5dd47`) a ajouté l'encodeur Vision CUDA Pixtral (`--vision mistral5-nano-vision-q8_0.gguf`, 1,66 Go). Par défaut, Ortaria réserve `608 Mio` de cache VRAM persistant (`DS4_M5_VISION_CACHE_MB`), ce qui fait déborder WDDM à 6 200 experts. En passant **`DS4_M5_VISION_CACHE_MB=0`** (sans `DS4_M5_VISION_PIN`), les poids vision sont streamés à la demande puis libérés : **0 Mo de VRAM résidente supplémentaire**, **99 % de la vitesse texte conservée** (`92,7 / 96,7 / 113,9 tok/s`), et **OCR exact en 4,45 s**.

| Profil Ortaria v2 (`128K` + Vision CUDA) | Experts VRAM | VRAM utilisée (libre) | CSV (tok/s) | Story FR (tok/s) | Copy (tok/s) | Temps OCR |
|---|---:|---|---:|---:|---:|---:|
| **Standard 24 Go (`DS4_M5_VISION_CACHE_MB=0`)** | 6 200 | 22,8 Go *(1,35 Go libre)* | **92,7** *(pic 97,8)* | **96,7** *(pic 97,8)* | **113,9** *(pic 117,5)* | **4,45 s** |
| **Budget VRAM 18 Go (Twitch / OBS `-6 Go`)** | 4 000 | **17,6 Go *(6,58 Go libre)*** | **55,2 → 61,2** | **60,9 → 64,8** | **78,1 → 82,4** | **9,79 s** |

### Forces et limites d'Ortaria

- **Forces** : vitesse record absolue sur RTX 4090 24 Go + 32 Go RAM (**`92,7–113,9 tok/s` en 128K avec Vision CUDA**, jusqu'à **`105,8–134,5 tok/s`** en 8K texte), binaire C/CUDA autonome multi-arch (`sm_86`/`sm_89`/`sm_120` + PTX) installé en 1 clic (`runtime-ortaria-win-v2`), zéro Python, **0 lecture SSD en inférence** sur 32 Go RAM, et **mode Budget VRAM** fluide même avec OBS/Twitch (`6,58 Go` libres).
- **Limites** :
  - **Quantification Q3_K-GPTQ** (plus compressée que MXFP4 natif).
  - **Windows x64 + NVIDIA Ampere/Ada/Blackwell ≥ 24 Go VRAM + ≥ 32 Go RAM + pilote ≥ 580** uniquement (profil masqué automatiquement sur les autres configurations).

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

### Mesures locales RTX 4090 (Windows 11, 32 Go RAM — mesuré le 2026-12-21)

Mesuré à froid (zéro I/O concurrent) avec `ninfer-serve 2026-12-21.5+0d0e256` et `NemoChonk-Nano-95B-A7B-Preview-MXFP4-ninferall-v4.ninfer` (`56,91 Go`), `ctx=8192`, `--spec mtp --draft-tokens 2 --lookup-ngram 8 --vision --vision-residency overlay` :

| Profil NInfer-all | Chargement | CSV (tok/s) | TTFT CSV | Story FR (tok/s) | Copy (tok/s) | Recall 180 | Qualité | VRAM / RAM libre |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| **Host (`--expert-host-mib 12288`) + Vision overlay** | 38,7 s | **17,4** | 3,02 s | **19,5** | **25,5** | 7,26 s | **6/6 strict** | 23,4 Go / 3,3 Go libre |
| **Disk (`--expert-residency disk`) + Vision overlay** | 15,1 s | 14,6 | 3,54 s | 14,8 | 23,4 | 20,62 s | **6/6 strict** | 23,4 Go / 9,0 Go libre |

- **Qualité MXFP4 : 6/6 strict parfait** (`calc=9210`, `sort=[-2, 0, 3, 7, 11]`, `call` JSON exact, `python=[8, 5, 2]` sans guillemets, `fr=B39`, `recall=K1062`).
- **Vision Pixtral overlay : validée et précise** : sur une capture d'écran d'interface française (`2 135` tokens prompt dont image, `180` tokens générés dont `116` de réflexion), réponse exacte caractère par caractère en **17,46 s** sans aucun surcoût VRAM (les 3 120 Mio de l'encodeur Pixtral restent en RAM épinglée et streamés via une fenêtre GPU de `208 Mio`).
- **Pourquoi `17–25 tok/s` ici contre `102–136 tok/s` sur la doc 4090 Linux ?**
  - L'artefact MXFP4 contient **50,8 Gio d'experts routés** (`51 984 Mio`).
  - Sur Windows 11 **32 Go RAM**, la limite WDDM d'épinglage (~14,5 Go) doit être partagée entre l'encodeur Vision (`3,1 Go`), le cache contexte (`4,4 Go`), l'embedding (`1,5 Go`) et les experts hôtes (`9,55 Go` épinglés + `4,90 Go` verrouillés). Avec `11,18 Go` de cache VRAM GPU, **environ 26 Go d'experts restent lus sur le SSD NVMe à chaque token** (`42 432 MiB read from the artifact's files` dans les logs).
  - **Verdict NInfer-all sur Mistral 5** :
    - Sur **32 Go RAM Windows** : **5,5× à 6× plus lent qu'Ortaria Turbo** (`17–25` vs `106–134 tok/s`), car MXFP4 déborde sur le SSD.
    - Sur **64 Go+ RAM** (ou Linux sans plafond WDDM 50 %) : devient le candidat **tout-en-un #1** (100+ tok/s + MXFP4 6/6 + Vision Pixtral overlay + LoRA OpenUncensored).
    - Sur **Qwen4 35B-A3B et Muse Glimmer 1.5 30B** (qui tiennent largement dans 24 Go VRAM + 32 Go RAM) : **NInfer-all surpasse `llama.cpp`** — voir mesure ci-dessous !

### Mesure bonus : Muse Glimmer 1.5 30B + DFlash-2 + Vision (`32K` et `128K`, RTX 4090, 2026-12-21)

Comparatif direct sur la même RTX 4090 entre `llama.cpp b13494` (`UD-Q4_K_XL` + `dflash2` Q4_K_M + `mmproj`, KV `q8_0`) et `NInfer-all 2026-12-21.5` (`Muse-Glimmer-1.5-30B-NVFP4-ninferall-v4.ninfer`, `17,98 Go` tout-en-un : **poids stockés en NVFP4, exécutés en W4A16 sur RTX 4090** — seuls les GPU Blackwell disposent de Tensor Cores matériels FP4 `W4A4`).

| Moteur (`ctx=128K`, DFlash-2 + Vision) | Chargement | VRAM / RAM libre | CSV (court) | Story FR (court) | Copy (court) | Prefill `75 102` tok | Décode à 75K | Prefill `112 479` tok | Décode à 112K | Rappel 75K / 112K |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **`NInfer-all 2026-12-21.5`** *(poids NVFP4 → W4A16 sur 4090)* | **10,1 s** | 22,5 Go / **16,0 Go** | **227,5** | 91,1 | **364,4** | 40,1 s (`1 874 tok/s`) | 84,5 tok/s | 64,4 s (`1 747 tok/s`) | **78,3 tok/s** | **100 % / 100 %** |
| **`llama.cpp b13494`** (`UD-Q4_K_XL`, KV `q8_0`) | 14,6 s | **20,5 Go** / 8,0 Go | 173,0 | **96,3** | 306,8 | **29,3 s (`2 565 tok/s`)** | **87,7 tok/s** | **47,3 s (`2 380 tok/s`)** | 74,4 tok/s | **100 % / 100 %** |

- **Zéro perte de débit entre `32K` et `128K`** sur les deux moteurs (les débits courts à `32K` et `128K` sont identiques au dixième près).
- **Vision vérifiée** sur capture d'écran française : `NInfer-all` répond exactement en **2,38 s** avec DFlash-2 actif.
- **Verdict Muse Glimmer 128K sur RTX 4090** : **`llama.cpp b13494`** garde l'avantage en **prefill long contexte (+36 %)** et en **VRAM (-2 Go)** ; **`NInfer-all`** gagne nettement en **écriture code/copie (+19 % à +32 %)**, en **chargement (10,1 s)**, en **décodage à 112K (78,3 tok/s)** et en **RAM libre (+8 Go)**.
- *(Note : **Strata `v0.2.36`** ne supporte pas encore l'architecture Muse Glimmer 1.5.)*

---

## 6. Fiche technique : Basalt (`jesdga95/basalt`) — Référence NVIDIA Blackwell

> **Compatibilité matérielle** : **exclusif NVIDIA Blackwell** (`sm_120` : RTX 5060 Ti / 5070 / 5080 / 5090 / RTX PRO 6000 Blackwell ; `sm_121` : DGX Spark GB10 & RTX Spark Arm64). **Impossible à lancer sur RTX 4090 (`sm_89`)** — documenté ici comme référence absolue pour toute future machine Blackwell (portable RTX 5080, RTX 5090, DGX Spark).

- **Dépôt source** : [jesdga95/basalt](https://github.com/jesdga95/basalt) (9 030★, licence MIT, C++/CUDA natif + serveur HTTP Python `uv`, APIs **OpenAI** et **Anthropic** + UI web intégrée).
- **Release vérifiée** : [`v0.10.0`](https://github.com/jesdga95/basalt/releases/tag/v0.10.0) (2026-12-19) — archives précompilées Linux & Windows (`x64` et `Arm64`, ~93 Mo, nécessite pilote NVIDIA R580+ et `cublas64_13.dll` / `cublasLt64_13.dll`).
- **Modèles supportés** : Mistral 5 Nano, Muse Glimmer 1.5, Qwen4-35B-A3B, DeepSeek-V4.1-Flash, Qwen3.8-27B/Flash-Next, Gemma 4, GLM-5.3-Flash, Hy4-Flash, Inkling 2 Mini, ERNIE-5.5-Flash.
- **Pack Mistral 5 tout-en-un (`.basalt`)** : [jesdga/Mistral-5-Nano-Basalt](https://huggingface.co/jesdga/Mistral-5-Nano-Basalt) — `Mistral-5-Nano-Preview-MXFP4.basalt` (**55,15 Gio** avec vision Pixtral).
  - Experts routés : **MXFP4 natif bit-exact** (calculés sur Tensor Cores INT8 contre les octets MXFP4 en place).
  - Projections denses / attention / DeltaProduct / output head : **MXFP8 W8A8** sur Tensor Cores FP8 block-scaled de Blackwell.
  - Cache KV ultra-compact : **6,4 Ko/position** en FP8/INT8 (`106 Mio` à 16K, `1,6 Gio` à 256K, **`6,4 Gio` à 1 048 576 tokens** — rappel exact validé jusqu'à 1,035M tokens).

### Capacités clés sur Mistral 5

1. **Vision Pixtral (`--vision dynamic`)** : encodeur 30 couches (3,1 Gio) en RAM épinglée, emprunte jusqu'à `0,85 Gio` de VRAM au cache d'experts pendant l'encodage puis les libère immédiatement pour le décodage (jusqu'à 1 540 px de côté, ratio conservé).
2. **Spéculatif MTP + Lookup (`--spec 4`)** : bloc MTP intégré (ancre + 3 brouillons) + lookup glouton jusqu'à **31 tokens** sur les répétitions/structures, avec garantie bit-exacte par rapport au décodage simple.
3. **Gestion mémoire hybride + multi-GPU (`--gpu-mode peer`)** : experts chauds en VRAM, reste en RAM épinglée (avec gestion explicite du plafond Windows host VMM) + calcul CPU parallèle des misses, ou répartition sur 2 à 6 cartes Blackwell en peer-to-peer.
4. **Format Mistral v15 complet** : `reasoning_effort` (`low`/`high`/`max`), `tool_calls` streamés, `json_schema` / `json_object` contraints par grammaire.

### Performances annoncées par le projet (doc officielle, `basalt-bench --kv int8 --max-context 32768`)

| GPU Blackwell | Spéculatif | Conversation | Sortie structurée | Prose | Prefill 16K | Prefill 64K |
|---|---|---:|---:|---:|---:|---:|
| **RTX 5090** (400 W) | Off (`--spec 0`) | 204 tok/s | 203 tok/s | 203 tok/s | 11 620 tok/s | **11 956 tok/s** |
| **RTX 5090** (400 W) | **MTP (`--spec 4`)** | **283 tok/s** | **447 tok/s** | **268 tok/s** | 11 620 tok/s | **11 956 tok/s** |
| **RTX 5090 + RTX 5060 Ti** (peer) | **MTP (`--spec 4`)** | **302 tok/s** | 435 tok/s | **302 tok/s** | 11 588 tok/s | **11 991 tok/s** |
| **RTX 5060 Ti 16 Go** (180 W) | Off (`--spec 0`) | 65 tok/s | 67 tok/s | 65 tok/s | 3 899 tok/s | — |
| **RTX 5060 Ti 16 Go** (180 W) | **MTP (`--spec 4`)** | **80 tok/s** | **143 tok/s** | **79 tok/s** | 3 899 tok/s | — |

### Commande reproductible (machine NVIDIA Blackwell uniquement)

```powershell
# Téléchargement du pack (55,15 Gio avec vision Pixtral)
hf download jesdga/Mistral-5-Nano-Basalt Mistral-5-Nano-Preview-MXFP4.basalt --local-dir models

# Vérification environnement (pilote R580+, cuBLAS 13, uv .venv)
.\bin\basalt.exe doctor

# Lancement serveur OpenAI/Anthropic avec Vision dynamique + MTP-4 + KV INT8
.\bin\basalt.exe serve models\Mistral-5-Nano-Preview-MXFP4.basalt `
  --vision dynamic --spec 4 --kv int8 --max-context 32768
```

---

## 7. Stratégie moteur pour `ia-locale` & guide pour futures comparaisons IA

### Politique de stabilité (zéro bug pour les nouveaux utilisateurs)

1. **`llama.cpp b13494` reste la valeur sûre par défaut** pour tous les modèles et tous les utilisateurs (NVIDIA, AMD, Intel, Mac) : binaire officiel auto-téléchargé, zéro compilation, vision + DFlash-2 simultanés, et **+36 % plus rapide en prefill 128K** sur Muse Glimmer 1.5 que NInfer-all.
2. **`Ortaria Turbo` (`ds4-server.exe`) est l'accélérateur optionnel dédié à Mistral 5 128K** : sur RTX 4090 + 32 Go RAM, le gain est massif (`94–121 tok/s` en 128K, `84,8 tok/s` à 112K remplis, contre `56,7 tok/s` sur `llama.cpp`). Le profil reste **invisible pour les nouveaux utilisateurs** tant que le binaire `ortaria-win-sm89` n'est pas installé localement.
3. **`NInfer-all`** et **`Basalt v0.10.0`** sont suivis et documentés ici comme références (NInfer-all brille sur Muse Glimmer NVFP4 +32 % en génération code et sur Mistral 5 avec 64 Go+ RAM ; Basalt est la référence absolue sur NVIDIA Blackwell `sm_120`/`sm_121`).

### Protocole pour de futures comparaisons IA

Lorsqu'une IA est chargée de comparer ou re-tester ces moteurs sur ce PC :

1. **Vérifier l'état du GPU avant toute mesure** (`nvidia-smi`) : aucun autre `ds4-server.exe`, `ninfer-serve.exe` ou `llama-server.exe` ne doit occuper la VRAM.
2. **Toujours mesurer les 4 axes** : vitesse de décodage (`csv`/`story`/`copy`), **TTFT / prefill** (court et long contexte), **qualité** (6 contrôles `bench.py`), et **capacités** (vision, appels d'outils, raisonnement, non-censuré).
3. **Comparer à matériel identique** : sur 32 Go RAM Windows, vérifier explicitement que le moteur respecte le plafond WDDM `cudaHostAlloc` (~14,5 Go) sans pagination disque silencieuse ni crash OOM.
4. **Conserver les fichiers bruts `.jsonl`** dans `D:\MUSE-Nemo-4090\clean\` et reporter les médianes (jamais un pic isolé) dans le tableau de la section 3.
