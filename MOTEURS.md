# Moteurs d'inférence suivis

Le plugin tourne sur **llama.cpp**. Cette page suit huit autres moteurs
(Strata, PolyStrata, Basalt, Maya, RustingStrata, TensorFold, **Ortaria** et **NInfer-all**) pour savoir si l'un d'eux mérite un jour d'être proposé en
option. Deux le sont, chacun pour ses propres modèles et jamais choisis d'office : **Ortaria**
(Mistral 5, NVIDIA 24 Go) et **Basalt** (Muse Glimmer 1.5, RTX 50). **Les autres ne sont ni
installés, ni téléchargés, ni lancés par le plugin ou par l'installateur.**

Dernière mise à jour : 2026-12-25 (Basalt).

Pour la fiche technique détaillée et reproductible dédiée à **Mistral 5 (`NemoChonk-Nano-95B-A7B`)** comparant **Ortaria**, **NInfer-all**, **Strata** et **llama.cpp** sur notre PC de référence (RTX 4090 24 Go, Ryzen 7 9800X3D, 32 Go RAM, Windows 11), voir [`docs/MOTEURS-MISTRAL5.md`](docs/MOTEURS-MISTRAL5.md). Ces projets sortent une version presque chaque jour : un
chiffre de plus d'une semaine est probablement dépassé.

Chaque chiffre de cette page porte sa source :

- **mesuré ici** : sur notre PC de test, avec le protocole décrit plus bas ;
- **doc du projet** : annoncé par le dépôt du moteur, pas vérifié par nous ;
- **tiers** : mesuré par quelqu'un d'autre, sur une autre machine.

## Vue d'ensemble

Le modèle de référence est Qwen4 35B-A3B, celui que le plugin conseille par défaut.

| Moteur | Version vue | Qwen4 35B-A3B | Charge nos GGUF Unsloth et notre Engram tels quels | Matériel pour Qwen4 | Mesuré ici | Place dans le plugin |
| --- | --- | --- | --- | --- | --- | --- |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | b12977 | Oui | Oui | NVIDIA, AMD, Intel Arc, Mac | Oui | **Moteur du plugin** |
| [PolyStrata](https://github.com/simplexai-labs/PolyStrata) | v0.2.20-poly.10 (2026-12-04) | Oui, depuis cette version | Oui, vérifié ici | NVIDIA RTX 20 à 50 ; AMD compilé mais jamais lancé sur une carte ; Mac en bêta ; pas d'Intel Arc | Oui, RTX 4090 | Candidat « turbo » NVIDIA 16 Go, à revoir dans une ou deux versions |
| [Strata](https://github.com/Niko1221/Strata) | v0.2.26 (2026-12-04) | Oui, depuis cette version | Annoncé pour les GGUF Unsloth (UD-Q4_K_XL, UD-IQ4_XS, UD-IQ3_XXS) ; conversion et Engram à vérifier | NVIDIA depuis les GTX 10, AMD RX 6000 à 9000, Intel Arc sous Linux, Mac | Non | **Prochain à mesurer** : le seul qui couvre presque le même matériel que llama.cpp |
| [Basalt](https://github.com/jesdga95/basalt) | v0.11.0 | Oui (Qwen4, Muse Glimmer 1.5 et Mistral 5 Nano) | Non : pack `.basalt` dédié (`55,15 Gio` MXFP4+MXFP8 avec vision pour Mistral 5) | NVIDIA Blackwell uniquement (RTX 50 `sm_120`, DGX/RTX Spark `sm_121`) | Premiers chargements sur RTX 5080 Laptop | **Recommandé sur RTX 50 de 16 Go, en option sur les autres**, pour Muse Glimmer 1.5 (voir plus bas). Doc du projet, Mistral 5 : `268–447 tok/s` sur 5090, `79–143 tok/s` sur 5060 Ti |
| [Maya](https://github.com/mw00/project-maya) | v1.1.94 (2026-12-04) | Non | Sans objet | Sans objet | Non | À surveiller seulement |
| [Ortaria (`ds4-server`)](https://github.com/OrtariaCore/NemoChonk-3090) | Portage natif Windows CUDA `sm_89` (2026-12-21) | Non (spécialisé Mistral 5 / MoE) | Non : GGUF `Q3K-GPTQ` dédié (`45,68 Go`) + `hotlist.txt` | NVIDIA CUDA (Linux natif ; portage Windows compilé ici) | Oui, RTX 4090 (Mistral 5) | **Vainqueur absolu sur Mistral 5 (32 Go RAM)** : `105,8–134,5 tok/s`, 0 lecture SSD, pas de vision Mistral 5 |
| [NInfer-all](https://github.com/iamwavecut/ninfer-all) | `2026-12-21.5` (Windows CUDA 13.4) | Oui (doc : `589,6 tok/s` médiane / `672,7` pic sur 4090) | Non : conteneur `.ninfer` v4 tout-en-un (`56,91 Go` MXFP4 pour Mistral 5) | NVIDIA Pascal → Blackwell (Windows + Linux, binaires officiels) | Oui, RTX 4090 (Mistral 5) | **Meilleur moteur complet (MXFP4 6/6 + Vision Pixtral overlay + LoRA)**, mais bridé à `17–25 tok/s` sur 32 Go RAM (requiert 64 Go+ RAM pour atteindre 100+ tok/s sur Mistral 5) |

Les quatre sont sous licence MIT et parlent l'API OpenAI et l'API Anthropic en local. Strata
est le tronc (créé le 2026-09-24) ; Basalt en est un fork, Maya en est issu, PolyStrata
reprend son moteur et en ajoute un second. Ces trois dépôts ont été créés le 2026-10-06.

## PolyStrata face à llama.cpp, mesuré ici

### Verdict

- **Plus rapide à quant égal, mais loin du « 2× » de son graphique.** Sur une carte 24 Go,
  il écrit 5 à 10 % plus vite que llama.cpp (10 à 20 % en réflexion) et lit les prompts
  40 % moins vite.
- **Le vrai gain est sous budget de VRAM.** Quand une partie du modèle déborde en RAM, il lit
  les prompts 2 à 3,3 fois plus vite. L'écriture gagne 40 à 65 % à 16 Go, 17 % à 12 Go, rien
  à 8 Go. À 12 et 8 Go, elle est même plus lente que llama.cpp juste après la lecture à froid
  d'un long prompt.
- **Pas assez de matériel couvert pour remplacer llama.cpp.** Qwen4 n'a de binaire éprouvé
  que pour NVIDIA.
- **Intégrable.** Il charge nos fichiers sans conversion ; l'API, les outils, le raisonnement
  et la vision fonctionnent.

### Conditions

- PC : RTX 4090 24 Go (pilote 621.01), Ryzen 7 9800X3D, 32 Go de RAM, Windows 11.
- PolyStrata : binaire Windows officiel `strata-poly-windows-x64-ba2ae79b8a871167.zip`
  (SHA-256 conforme aux notes de version), CUDA 13.
- llama.cpp : `llama-server` b12977 CUDA 12.4, celui du plugin, lancé avec les arguments
  exacts du plugin.
- Contexte 64K, vision chargée, une conversation, environ 22,5 Gio de VRAM libres au
  lancement.
- Écriture : 1 200 tokens de code, réflexion coupée sauf mention. « Prod » = l'échantillonnage
  du plugin (`temperature 1.0, top_p 0.95, top_k 20`).
- Vitesses lues dans les `timings` de chaque serveur et recoupées avec l'horloge du client.

### Carte 24 Go, UD-IQ4_XS

| Mesure | llama.cpp + MTP (3 passes) | PolyStrata, MTP par défaut (2 passes) | PolyStrata + DFlash2 | PolyStrata + BasinKV |
| --- | ---: | ---: | ---: | ---: |
| Chargement | 13,8 à 14,8 s | 27 à 30 s | 26,6 s | 29,1 s |
| VRAM du processus en charge | 21,9 Gio | 21,2 Gio | 21,2 Gio | 21,2 Gio |
| RAM libre minimale du PC | 0,1 à 1,0 Gio | 5,5 à 7,8 Gio | 6,8 Gio | 7,6 Gio |
| Écriture, glouton | 189 à 200 tok/s | 208 à 247 | 231 | 218 |
| Écriture, « prod » | 203 à 210 | 220 à 224 | 235 | 233 |
| Écriture « prod », réflexion seule | 147 à 157 | 171 à 178 | 175 | non mesuré |
| Écriture sans spéculatif | 144 à 146 | 197 à 203 | non mesuré | non mesuré |
| Lecture d'un prompt de 8 667 tokens | 5 240 à 5 730 tok/s (1,5 à 1,7 s) | 3 343 à 3 348 (2,6 s) | 3 060 (2,8 s) | 7 048 (1,25 s) |
| Lecture d'un prompt de 13 664 tokens | 5 873 (2,4 s) | 3 318 (4,1 s) | 3 076 (4,5 s) | non mesuré |
| Tour 2, délai avant le premier token | 0,10 à 0,14 s | 0,08 à 0,13 s | 0,09 à 0,16 s | 0,09 s |

Le cache de préfixe fonctionne sur les deux moteurs : au tour 2, 8 762 tokens sur 8 785 sont
réutilisés, et 13 691 à 13 726 sur 13 760 à 13 795.

BasinKV lit plus vite parce que c'est une attention approchée : il garde 2 048 tokens exacts
en VRAM et ne rappelle depuis la RAM que les blocs les mieux notés. Sa qualité sur de longs
contextes n'a pas été vérifiée ici.

### Cartes 16, 12 et 8 Go, UD-IQ3_XXS

La 4090 est bridée à un budget de VRAM (taille de la carte moins 1 Gio). llama.cpp reçoit le
`--fit-target` que calcule le plugin, PolyStrata un `--vram-reserve-mib` recalibré pour tenir
le même budget.

| Profil | Moteur | VRAM tenue | Écriture glouton / prod | Lecture 8,7K (délai) | Lecture 13,7K (délai) | Écriture juste après la lecture à froid (8,7K / 13,7K) | Écriture au tour suivant | RAM libre min. |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 16 Go, 64K | llama.cpp | 14,7 à 14,9 Gio | 111 / 109 | 1 294 (6,7 s) | 1 337 (10,4 s) | 94 / 87 | 93 | 3,1 Gio |
| 16 Go, 64K | PolyStrata | 14,6 à 15,1 Gio | 158 / 180 | 2 513 (3,5 s) | 2 645 (5,2 s) | 141 / 120 | 152 | 6,0 Gio |
| 12 Go, 64K | llama.cpp | 10,8 à 11,0 Gio | 78 / 81 | 764 (11,4 s) | 800 (17,3 s) | 70 / 64 | 71 | 2,8 Gio |
| 12 Go, 64K | PolyStrata | 10,5 à 11,1 Gio | 91 / 96 | 1 972 (4,4 s) | 2 177 (6,3 s) | 58 / 53 | 84 | 6,0 Gio |
| 8 Go, 32K, vision CPU | llama.cpp | 6,8 à 7,0 Gio | 65 / 67 | 617 (14,1 s) | 655 (21,1 s) | 58 / 54 | 57 | 2,5 Gio |
| 8 Go, 32K, vision CPU | PolyStrata | 6,1 à 6,6 Gio | 62 / 73 | 1 795 (4,8 s) | 2 138 (6,4 s) | 41 / 34 | 58 | 4,1 Gio |

Temps total du premier tour d'agent (13,7K tokens lus, puis un appel d'outil) : 10,7 / 17,8 /
21,7 s pour llama.cpp à 16 / 12 / 8 Go, contre 5,6 / 7,2 / 7,8 s pour PolyStrata. Outils,
raisonnement et vision corrects sur les six lignes.

### Limites de ces mesures

- **Une seule passe** par profil bridé ; deux ou trois sur IQ4_XS, où la dispersion atteint
  ±5 % (et 208 à 247 tok/s sur le glouton de PolyStrata).
- **La carte est une 4090 dont on bride la VRAM.** Une vraie carte de 8, 12 ou 16 Go a moins
  de débit mémoire : les deux moteurs y seront plus lents, pas forcément dans les mêmes
  proportions.
- **UD-IQ3_XXS n'est pas dans la liste officielle de PolyStrata** (UD-IQ2_XS, Q2_K_XL,
  Q3_K_XL, IQ4_XS, Q4_K_XL, Q6_K_XL, Q8_K_XL). Il charge et tourne, sans garantie du projet.
- **32 Go de RAM pour 32 Go de fichiers** : les chargements à froid n'ont pas été isolés. À
  12 et 8 Go, PolyStrata ne s'est accordé que 1,0 et 3,6 Gio de RAM pour les experts hors
  VRAM ; `--ram-experts-mib -1` n'a pas été essayé et pourrait corriger la baisse d'écriture
  après un long prompt.
- Sur le profil 8 Go, PolyStrata a tourné avec environ 0,4 Gio de VRAM de moins que llama.cpp.
- Fils du processeur : 8 pour llama.cpp (réglage du plugin), 11 pour PolyStrata (son défaut).
- AMD, Intel, Mac et Linux n'ont pas été testés ici.

### D'où vient le « 399 tok/s » du graphique

Doc du projet : UD-IQ2_XS (le plus petit quant, entièrement en VRAM) avec le brouillonneur
DFlash2 `Q8_0`, décodage glouton, prompt de maths, RTX 4090 D sous Linux. Son « 2,05× » face
à llama.cpp est mesuré sur une RTX PRO 6000 96 Go : 301,1 tok/s contre 146,8 pour un
`llama-server` avec MTP. Ici, notre llama.cpp b12977 fait 144 à 146 tok/s **sans** MTP et 203
à 210 avec, sur une 4090 : l'écart mesuré tombe à 5 à 10 %.

Recoupement : la doc annonce 245 tok/s pour UD-Q4_K_XL + DFlash2 sous Linux, on mesure 231 à
235 pour UD-IQ4_XS + DFlash2 sous Windows. Les vitesses annoncées pour PolyStrata se
retrouvent donc ici. En revanche on n'a pas reproduit leur référence llama.cpp (autre carte,
autre quant, autre système) : on ne sait pas d'où vient l'écart entre leur « 2× » et nos 5 à
10 %.

### Ce qui marche comme dans llama.cpp, et ce qui diffère

| Fonction | PolyStrata | Vérifié ici |
| --- | --- | --- |
| API OpenAI et flux SSE | Oui, mais le serveur HTTP est un programme Python (`terminal/serve/server.py`, Python 3.10+) qui pilote `strata-poly.exe` | Oui |
| Appels d'outils | Oui, avec le gabarit Jinja du GGUF (extrait une fois par quant, quelques secondes) | Oui, sur tous les profils |
| Raisonnement | `reasoning_content`, `reasoning_effort` off / low / high / xhigh | Oui. Différence : le serveur ferme la réflexion aux 3/4 de `max_tokens` pour garder la place de la réponse |
| Vision `mmproj-BF16.gguf` | Oui, dans un processus séparé (1 054 Mio de VRAM, ou processeur) | Oui, avec MTP comme avec DFlash2 |
| Table Engram | Pas d'option `--ple` : le moteur cherche un fichier `…-00002-of-00002.gguf` à côté du premier | Oui : notre fichier Engram est accepté tel quel sous ce nom, 0 VRAM |
| MTP | Intégré, actif par défaut | Oui, 63 à 77 % de brouillons acceptés. Il ajoute environ 10 % au moteur nu, contre 40 % chez llama.cpp |
| DFlash2 | Poids séparés de 790 Mo | Oui. Face au MTP : +5 à +7 % en écriture, −8 % en lecture, +542 Mio de VRAM |
| Cache de préfixe entre les tours | Oui | Oui |
| Budget de VRAM | Répartition par expert, ajustée en cours de route, mais pas de cible : seulement une réserve (`--vram-reserve-mib`) | Dépassement de 1,6 à 2,0 Gio du budget visé sans recalibrage |

### Matériel pour Qwen4 (doc du projet)

| Cible | État |
| --- | --- |
| NVIDIA RTX 20 / 30 / 40 / 50 | Binaire prêt, CUDA 13, pilote 580 ou plus récent. Mesuré par le projet sur RTX 4090 D, RTX 5060 Laptop et RTX PRO 6000 ; ici sur RTX 4090 |
| NVIDIA GTX 10, V100 | Pas de binaire : à compiler sur le PC, « untested » pour Qwen4 |
| AMD | Binaire prêt (HIP / ROCm), Windows et Linux, mais « not yet measured on physical AMD GPU hardware ». Pas de vision, pas de Vulkan |
| Intel Arc | Non |
| Mac à puce Apple | Bêta (Metal, macOS 15+). Mesuré par le projet sur un M5 Ultra 256 Go seulement |

### Ce qu'il faudrait pour le proposer dans le plugin

1. Embarquer un Python et ses paquets, plus deux DLL CUDA 13 (environ 0,4 Go), et exiger le
   pilote NVIDIA 580 ou plus récent.
2. Créer un lien `…-00002-of-00002.gguf` vers l'Engram déjà téléchargé (aucun octet de plus).
3. Remplacer `--fit-target` par un calcul de réserve de VRAM, avec environ 2,2 Gio de marge
   quand la vision est sur la carte, et le vérifier après chargement.
4. Attendre une ou deux versions : le support de Qwen4 est sorti le jour du test.

## Strata

Doc du projet (notes de la version 0.2.26, sortie le 2026-12-04), rien n'est mesuré ici.

- **Qwen4** arrive avec cette version, dans un moteur à part (`strata-q4-lite` 0.1.74). Il lit
  ses propres fichiers `.strata` (Compact 11,49 Go pour 12 Gio de VRAM, Balanced 22,64 Go pour
  24 Gio, Ultra 28,08 Go pour 32 Gio) **et les GGUF Unsloth UD-Q4_K_XL, UD-IQ4_XS et
  UD-IQ3_XXS**, soit les deux quants du plugin. Un brouillonneur MTP est proposé en option.
- **Matériel annoncé** : NVIDIA des GTX 10 aux RTX 50 (paquets CUDA 12.9 et CUDA 13.0) sous
  Windows et Linux, DGX Spark ; AMD RX 6000, 7000 et 9000 sous Windows et Linux, Strix
  Halo sous Linux ; Intel Arc sous Linux (Windows annoncé) ; Mac à puce Apple, macOS 15+.
- **Ce que le projet a réellement testé** : contrôle de qualité sur RTX 3060, 3090, 4090,
  5070, 5090, A6000, PRO 6000, Tesla P100 et DGX Spark ; sous Linux, Radeon AI PRO R9700
  (36 prompts sur 36), RX 7900 XT et RX 6700 XT (12 sur 36) ; un Mac M5 Max.
- **Ce qu'il n'a pas lancé sur une carte** : les paquets AMD pour Windows, les paquets Linux
  tels que livrés (AMD et NVIDIA) et les paquets Intel. La vision n'a été testée que sur Mac.
- **Poids** : le moteur Qwen4 pour Windows pèse 562 Mo (CUDA 13) ou 921 Mo (CUDA 12).
- **Agents** : `strata connect` écrit la configuration d'Oh My Pi, entre autres.

C'est le candidat le plus intéressant pour le plugin : il annonce presque le même matériel
que llama.cpp. À vérifier avant tout : qu'il charge bien notre Engram, sa vitesse de lecture
des prompts, et s'il lui faut un Python à côté.

## Basalt

### Dans le plugin

Basalt v0.11.0 fait tourner Muse Glimmer 1.5 30B. Sur une carte Blackwell de **16 Go**, avec
24 Go de RAM ou plus, le paquet 3,00 bits est le modèle **recommandé d'office**, et le moteur se
télécharge avec lui. Un modèle déjà choisi ne change pas. Sur les autres cartes compatibles,
ces paquets restent **en option**, en fin de liste, et llama.cpp garde sa recommandation. Tout
se règle à un seul endroit (`BASALT_RECOMMENDED`, dans `capet-local/server/basalt-catalog.ts`).

- **PC compatibles** : Windows x64, NVIDIA RTX 50 ou RTX PRO Blackwell (architecture CUDA
  12.0 exactement), pilote 580 ou plus récent. Le DGX/RTX Spark (12.1) n'est pas proposé.
  **Linux : non essayé, désactivé.**
- **Installation** : 571 Mo téléchargés (Basalt, cuBLAS 13 de NVIDIA, uv, Python 3.14.11 et
  dix paquets), 939 Mo sur le disque une fois finie. Mesuré ici : 40 secondes, environ 2 Go
  libres nécessaires pendant l'opération. Tout tient dans le dossier du moteur : ni
  administrateur, ni Python ou CUDA à installer, rien dans le registre ni dans le PATH. Les
  archives sont vérifiées par SHA-256, les paquets par le fichier de verrouillage de Basalt.
  La version de Python est figée (3.14.11) : uv 0.14.0 porte son empreinte SHA-256 et refuse
  une archive différente.
- **Modèles** : paquets STQ de `florian862-art`, un seul fichier avec la vision et le décodeur
  spéculatif DFlash-2.

| Carte | Paquet | Fichier | État |
| --- | --- | ---: | --- |
| 24 et 32 Go | STQ 3,50 bits | 16,4 Go | Non essayé par nous |
| 16 Go | STQ 3,00 bits | 14,9 Go | **Recommandé.** Essayé sur RTX 5080 Laptop : réponses, outils, image, 64K rempli |
| 16 Go, plus de marge | STQ 2,50 bits | 13,3 Go | Se charge, mesures en cours |
| 12 Go | STQ 2,00 bits | 11,7 Go | Non essayé par nous |
| 16 Go, non censuré | STQ 3,00 bits | 14,9 Go | En option, jamais conseillé. Paquet de `Temproll`, construit sur celui de 16 Go : 104 tenseurs de texte refaits, tout le reste identique à l'octet près (vérifié avec l'outil de Basalt) |

Pour 24 et 32 Go, le paquet NVFP4 de Meta (17,98 Gio) a été écarté. Doc du projet : le STQ
3,50 bits reste plus proche du modèle d'origine (divergence KL 0,0353 contre 0,0491) et prend
moins de place sur la carte (11,93 Gio de poids de texte contre 14,59).

### Mémoire

La conversation est gardée en 8 bits et la vision attend en RAM. Au lancement, le plugin part
de la VRAM réellement libre et essaie au plus cinq réglages, du meilleur au plus léger. Il
garde DFlash-2 en priorité et ne le coupe qu'en dernier.

Chargements constatés sur un RTX 5080 Laptop 16 Go qui affiche aussi l'écran (15,3 Gio libres,
conversation courte) :

| Paquet | DFlash-2 | Contexte | Réserve demandée | Résultat |
| --- | --- | ---: | ---: | --- |
| 3,00 bits | oui | 64K | 300 Mio | **premier essai du plugin** ; se charge ou non, à quelques Mio près |
| 3,00 bits | oui | 48K | 300 Mio | se charge quand 64K est refusé ; 1 059 Mio libres au plus bas |
| 3,00 bits | oui | 32K | 512 Mio | se charge |
| 3,00 bits | oui | 64K et 128K | 1 024 Mio | refusé |
| 3,00 bits | non | 128K | 1 024 Mio | se charge |
| 2,50 bits | oui | 64K et 128K | 1 024 Mio | se charge |

La réserve est ce que le plugin demande au moteur de ne pas prendre, pas ce qui reste à la
fin. Pour la première ligne : 300 Mio demandés, environ 1,5 Gio libres en fin d'essai court.

En 3,00 bits, 64K est à la limite de la carte : chargé une fois, refusé une autre pour 11 Mio
(1 957 nécessaires, 1 946 disponibles). Le plugin passe alors à 48K, puis à 32K, avant de
couper DFlash-2 : à 48K avec lui, environ 65 jetons/s en conversation et 148 en code ; à 64K
sans lui, 41. Un refus du moteur ajoute environ 10 s au chargement.

Avec OBS ou Streamlabs ouvert, le plugin laisse 2 560 Mio libres. Sur 16 Go, cela coupe
DFlash-2 et ramène le contexte à 32K, ou fait passer à llama.cpp. Ce réglage est prudent, pas
optimisé.

**À mesurer** avec le protocole de cette page : vitesses d'écriture et de lecture face à
llama.cpp, contexte rempli, OBS en enregistrement, cartes de 12, 24 et 32 Go.

### Si Basalt ne peut pas servir

Le plugin arrête Basalt et vérifie que chacun de ses processus a disparu, puis charge Muse
Glimmer 1.5 avec llama.cpp s'il est installé, et l'indique. Sinon il dit quoi installer.
Basalt n'est réessayé qu'au prochain démarrage de Paseo.

- **Sans relais** : sur une carte de 12 Go, aucun Muse Glimmer llama.cpp ne tient. Le modèle
  de 16 Go demande aussi 24 Go de RAM. Dans ces deux cas, il faut choisir un autre modèle.
- **Un processus de Basalt survit**, ou Windows lui compte encore de la mémoire sur la carte :
  aucun autre modèle n'est chargé, et le message dit quoi faire. Une mémoire prise par un autre
  programme, un jeu par exemple, ne bloque pas.
- **Le moteur s'arrête pendant une réponse** : elle n'est jamais relancée en silence, l'agent
  reçoit une erreur. Le serveur de Basalt relance seul un moteur à la demande suivante, sans
  option pour l'en empêcher (v0.11.0). Le plugin vérifie donc le moteur à chaque erreur et
  toutes les 500 ms, puis arrête tout. Une demande tombée entre deux vérifications peut encore
  atteindre Basalt : elle finit alors le plus souvent en erreur, et la suivante va à llama.cpp.
- **La carte ou le pilote ne convient plus** : les paquets déjà téléchargés ne sont plus
  proposés, on peut seulement les supprimer. Si l'un d'eux était choisi, le meilleur modèle
  llama.cpp déjà présent répond à sa place. Avec un pilote antérieur à 580, c'est le llama.cpp
  CUDA 13.5 habituel, comme sans Basalt : si lui non plus ne démarre pas, mets le pilote à jour.
- **Paseo s'est arrêté brutalement** : au démarrage suivant, un Basalt resté ouvert est arrêté
  avant tout chargement. S'il résiste, aucun modèle n'est chargé et le message le dit.

### Processus

`basalt.exe serve` (lanceur) démarre `python.exe` (serveur), qui démarre un second
`basalt.exe` : **c'est lui qui tient la VRAM**, et c'est le nom à donner à un logiciel qui
filtre par processus. Arrêter le modèle ferme tout. Journaux : `logs\basalt.log` et
`logs\basalt\` dans le dossier de données d'IA locale, sans clé ni texte des conversations.

### Différences avec llama.cpp

- Par la passerelle, seules les routes utiles aux agents sont ouvertes (`/v1/chat/completions`,
  `/v1/completions`, `/v1/responses`, `/v1/messages`). `/props`, `/slots` et les commandes du
  moteur sont fermées.
- Quand la limite de réflexion est atteinte, Basalt conclut avec sa propre phrase, pas celle
  du plugin.
- « Vision sur le processeur » n'existe pas avec Basalt : la vision attend déjà en RAM.
- Les images ne passent que jointes à la demande, jamais par une adresse ou un chemin de fichier.

### Les autres modèles (doc du projet)

Basalt sait aussi servir Qwen4 et Mistral 5 Nano, dans ses propres fichiers `.basalt` : il ne
lit pas nos GGUF. Le plugin ne les propose pas.

## Maya

Doc du projet, rien n'est mesuré ici.

- **Pas de Qwen4** au 2026-12-04. Maya vise les très gros modèles : GLM-5.3 (744B),
  DeepSeek-V4.1-Flash (748B), MiniMax-M3.1-Flash (428B), GLM-5.3-Flash (321B), Hy4-Flash
  (220B), Ling-3.2-air (128B), et Inkling 2 Mini (26B) pour le plus petit.
- **Matériel** : NVIDIA depuis les RTX 20 et la V100, une à seize cartes ; AMD RX 7900,
  RX 9070, Strix Halo ; Intel Arc en aperçu pour Inkling 2 Mini seulement. 32 Go de RAM au
  minimum, un SSD NVMe, et 75 à 470 Go de disque selon le modèle.

Sans rapport avec le plugin tant qu'il propose des modèles de 27 à 35B. À regarder de nouveau
si un modèle de 100B et plus devient utilisable sur un PC de 32 à 64 Go de RAM.

## Mesures de tiers

[Article de chats-llm.com](https://chats-llm.com/en/blog/strata-vs-basalt-qwen38-32gb-vram),
banc RTX 5080 16 Go + RTX 4060 Ti 16 Go sous Windows 11. Aucun de ces chiffres ne porte sur
Qwen4.

- Ornith-1.5 passé de `llama-server` à PolyStrata : +15,4 % en écriture (254,3 contre
  220,3 tok/s), pour une lecture de prompt environ quatre fois plus lente. Nos mesures sur
  Qwen4 ne retrouvent pas ce « quatre fois » : 40 % plus lent à 24 Go, plus rapide sous budget
  de VRAM.
- Inkling 2 Mini sur une RTX 5080 seule : Strata 295,7 tok/s (2026-11-28) ; PolyStrata 274,0
  puis 344,1 (2026-12-01) puis 256,5 à 276,7 (2026-12-02) ; Maya 97,9 puis 202,6. Le premier
  change d'une semaine à l'autre.
- Sa règle, qu'on reprend : une vitesse d'écriture ne dit rien sans le délai avant le premier
  token et le temps total. Leur réglage à 170 tok/s gelait 22 secondes à chaque tour.

## Comment on mesure

Pour qu'une mesure entre dans cette page :

1. **Même PC, même soir, mêmes fichiers.** Le moteur testé et llama.cpp chargent le même GGUF
   et le même Engram ; llama.cpp est lancé avec les arguments exacts du plugin.
2. **Même budget de VRAM.** Vérifié après chargement au compteur de Windows par processus,
   pas sur la foi de l'option passée.
3. **Trois chiffres, jamais un seul** : l'écriture (1 200 tokens de code, en glouton puis avec
   l'échantillonnage du plugin), la lecture d'un long prompt (8,7K et 13,7K tokens, avec le
   délai avant le premier token), et l'écriture au tour suivant.
4. **Un tour d'agent complet** : long prompt, appel d'outil, résultat, réponse. Plus un test
   de raisonnement et un test de vision.
5. **Le nombre de passes est écrit**, avec la dispersion quand il y en a plusieurs.
6. **Le binaire vient de la page de versions du projet**, son empreinte SHA-256 est comparée
   à celle publiée, et il tourne dans un dossier à part, sans toucher à l'installation du
   plugin.

## À mesurer

Liste au 2026-12-04, dans l'ordre.

1. **Strata 0.2.26** sur la RTX 4090, même protocole, sur UD-IQ4_XS puis UD-IQ3_XXS à 16, 12
   et 8 Go.
2. **PolyStrata sur une vraie carte 16 Go** (portable RTX 5080) : c'est là que son avantage
   est le plus net, et c'est le chiffre qui repose aujourd'hui sur une 4090 bridée.
3. **Basalt** sur le même portable, avec Muse Glimmer 1.5 face à llama.cpp (essais en cours).
4. **PolyStrata à 12 et 8 Go avec `--ram-experts-mib -1`**, pour voir si la baisse d'écriture
   après un long prompt disparaît.
5. **Une Radeon** : aucun de ces moteurs n'a de chiffre Qwen4 vérifié sur une carte AMD sous
   Windows.

## Mistral 5 Nano, essais du 19 décembre 2026

Windows, RTX 4090 24 Gio, Ryzen 7 9800X3D, 32 Gio de RAM. Même fichier
NemoChonk-Nano-95B-A7B-Preview-Q3_K_M.gguf, 8 threads, sans MTP.
Texte de prose répétitif de RustingStrata, 128 tokens en entrée, 256 demandés en sortie,
décodage glouton, trois passes successives. Les moteurs ont leurs propres chronomètres.

| Moteur | Décodage moyen | Min–max |
|---|---:|---:|
| llama.cpp b13494 CUDA, /completion, contexte 8192, fit-target 512, cache_prompt désactivé | 49,2 tok/s | 38,6–54,5 |
| [RustingStrata c8fcf10](https://github.com/RustingStudio/RustingStrata/tree/c8fcf10) compilé en release, bench --gpu --backend vulkan --pp 128 --tg 256 --reps 3 --threads 8 --vram-margin 512 | 39,8 tok/s | 29,5–45,3 |

RustingStrata préchauffe le prompt et mesure 431 tok/s en lecture. llama.cpp mesure
10,8 puis 166,6 et 184,5 tok/s. Le préchauffage diffère. Les sorties ne sont pas
vérifiées token par token. Ne pas extrapoler au code ni aux longs contextes.
Le binaire RustingStrata v1.8.6 publié refuse cette architecture.

[Strata 0.2.35](https://github.com/Niko1221/Strata/releases/tag/v0.2.35) demande
des poids .strata. Le [moteur GGUF source](https://github.com/Niko1221/Strata/tree/1503ce9/engine/src/nemochonk)
compilé pour SM89 avec CUDA 13.1 et MSVC 14.51 (contrôle de version CUDA forcé,
lecture Windows par blocs de 1 Mio) annonce 41,67 Gio d’experts côté hôte.
Essai arrêté sous pression mémoire avant mesure. Compact et DMTP-5 restent à tester
séparément. [PolyStrata](https://github.com/simplexai-labs/PolyStrata/pull/872)
et [Maya](https://huggingface.co/peasantsmith/NemoChonk-Nano-95B-A7B-Preview-Maya-GGUF)
n’ont pas été chronométrés.

### Strata Compact natif et DMTP-5, 19 décembre 2026

Essais séparés du GGUF ci-dessus. [Compact et DMTP-5](https://huggingface.co/strata-engine/NemoChonk-Nano-95B-A7B-Preview-Strata)
vérifiés par SHA-256. Strata 0.2.35, moteur ncx CUDA 13 0.1.85 sous Windows.
Allocation automatique échouée dans cudaMallocHost. Réglages fonctionnels
`serve --ram-gib 12 --vram-gib 22 --ctx 8192 --prefix-cache 0`, NCX_TMAX=512.
Sans spéculation, --spec 0. Avec recherche de répétitions, --spec 1.
Pour la dernière ligne, ajout de --dmtp5 et NCX_SPEC_MTP=1, sélection adaptative des propositions.
Le journal confirme le chargement du module, sans isoler son taux d’acceptation.

Décode en tok/s, moyenne de trois passes puis moyenne des deux dernières entre parenthèses.
Même suite d’identifiants en entrée, température 0, 256 tokens générés par passe,
sans réutilisation du préfixe. Contrôle llama.cpp b13494 en 8K, 8 threads, fit-target 512.
Les chronomètres sont propres à chaque moteur. Les poids diffèrent entre moteurs.

| Configuration | Complétion Python | Consigne Python (raisonnement) | Prose répétitive |
|---|---:|---:|---:|
| llama.cpp Q3_K_M | 53,4 (57,0) | 49,3 (55,7) | 52,1 (56,9) |
| Compact simple | 65,8 (73,5) | 51,7 (51,8) | 62,1 (62,4) |
| Compact + répétitions | 65,1 (73,1) | 52,3 (52,5) | 96,1 (98,1) |
| Compact + répétitions + DMTP-5 | 55,7 (60,6) | 46,5 (45,7) | 84,8 (84,4) |

Les 12 complétions contiennent la même fonction de fusion d’intervalles, vérifiée sur cinq cas.
La consigne conversationnelle consomme les 256 tokens principalement en réflexion.
Un seul exercice par colonne. Pas de conclusion sur la qualité générale, les outils ou la vision.
Retenir Compact sans DMTP-5 comme candidat à tester sur des tâches agent longues.

### TensorFold 1.4.7 et DFlash-2, 20 décembre 2026

Sur RTX 4090 (SM 8.9), les 16 modules CUDA NemoChonk de la version
[1.4.7](https://github.com/ashhart/TensorFold/tree/beb7f1f4e40e79d7f48c9b83ca36cf10a0d9a082)
ont été compilés en fatbin avec CUDA 13.1 et chargés par le pilote. MSVC 14.51,
contrôle de version de nvcc forcé pour cet essai isolé. Le noyau nc_df2_norm
a donné 49 152 valeurs BF16 identiques à la référence NumPy sur 16 lignes synthétiques
et le poids layers.0.input_layernorm.weight du [drafter](https://huggingface.co/TensorFold/NemoChonk-Nano-95B-A7B-DFlash2).
Ce test unitaire ne mesure ni une génération ni la qualité du modèle.

Le [backend CUDA](https://github.com/ashhart/TensorFold/blob/v1.4.7/zig/src/families/nemochonk/cuda/serve_engine.zig#L11-L16)
utilise un checkpoint natif. Aucun chemin GGUF Q3_K_M ou Q4_K_M identifié pour ce modèle.
Le [chargeur](https://github.com/ashhart/TensorFold/blob/v1.4.7/zig/src/families/nemochonk/cuda/weights.zig#L320-L329)
alloue les deux matrices MXFP4 et leurs échelles sur GPU pour tous les experts.
Les [paramètres officiels](https://huggingface.co/mistralai/NemoChonk-Nano-95B-A7B-Preview/blob/main/params.json)
donnent 28 × 512 × 2 × 4096 × 768 × (1/2 + 1/32) = 47 915 728 896 octets,
soit 44,625 Gio pour les seuls experts. La carte dispose de 24 Gio.
[Myelin Day-0](https://github.com/ashhart/TensorFold/blob/v1.4.7/docs/myelin.md#day-0-admission)
limite les MoE à 256 experts par couche et exige des experts dans chaque couche.
Aucune mesure de débit TensorFold possible sur cette configuration. Réévaluer quand
le backend NemoChonk proposera une répartition RAM/VRAM adaptée.

### Ortaria (ds4-server) et NInfer-all — 21 décembre 2026

Les fiches techniques complètes, architectures mémoire (contrainte WDDM 50 % RAM épinglée sur 32 Go),
support vision / MTP / LoRA et commandes reproductibles pour **Ortaria** et **NInfer-all** sont
documentés dans [docs/MOTEURS-MISTRAL5.md](docs/MOTEURS-MISTRAL5.md).

Résumé rapide sur RTX 4090 24 Go + Ryzen 7 9800X3D + 32 Go RAM (Windows 11, ctx=8192) :

- **Ortaria natif Windows CUDA (ds4-server.exe, MTP-2, 6 700 experts VRAM)** — *mesuré ici* :
  **99,2 tok/s** (CSV, TTFT  ,61 s), **101,8 tok/s** (story FR), **127,2 tok/s** (copy), chargement
  complet en 17–20 s. Pas de vision Mistral 5. Optimisation CUDA approfondie en cours.
- **NInfer-all (2026-12-21.5, Windows CUDA 13.4, .ninfer v4 MXFP4)** — *doc projet (mesure locale en cours)* :
  binaire Windows officiel sans compilation, **MXFP4 natif**, **vision Pixtral en overlay ( ,1 Go VRAM)**,
  **MTP-2 + lookup 8-gram**, **adaptateur LoRA OpenUncensored à la requête**, partage CPU AVX2 + GPU DMA.
  Annoncé sur RTX 4090 Linux à 101,9–119,7 tok/s (experts RAM, 136 tok/s avec AVX2) et 70,9–72,4 tok/s (disque).
