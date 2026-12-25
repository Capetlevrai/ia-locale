# IA locale pour Paseo

Un agent de code qui tourne **sur ta machine**, sans abonnement ni cloud : un plugin pour
[Paseo](https://paseo.sh) qui installe et règle tout seul le moteur (llama.cpp), l'agent
(Oh My Pi) et le modèle adapté à ta carte graphique.

> Version bêta. Ce dépôt contient le code source complet du plugin et des installateurs,
> pour que chacun puisse l'auditer.

## Télécharger

Le guide pas à pas est sur [capetlevrai.com](https://capetlevrai.com). Les installateurs sont aussi
dans **[Releases](https://github.com/Capetlevrai/ia-locale/releases)** : prends le fichier de ton système.

| Système | Fichier | Installation |
|---|---|---|
| Windows 10/11 | `CapetLocal-Setup.exe` | double-clic |
| Linux (x86_64) | `CapetLocal-Setup.sh` | dans un terminal : `bash ~/Downloads/CapetLocal-Setup.sh` |
| Mac à puce Apple (M1+) | `CapetLocal-Setup.sh` | dans le Terminal : `bash ~/Downloads/CapetLocal-Setup.sh` |

L'installateur met tout en place (Paseo, l'agent, le plugin, le moteur et le modèle conseillé),
puis ajoute l'agent « IA locale » à Paseo. Il peut être relancé sans risque. Aucun mot de passe
administrateur sous Linux et Mac. À la fin : ouvre Paseo, crée un agent et choisis « IA locale ».

Windows peut afficher « Windows a protégé votre ordinateur » : clique sur « Informations
complémentaires » puis « Exécuter quand même ».

## Ce qu'il faut

- Une carte **NVIDIA** de 8 Go ou plus (pilote récent ; **32 Go de RAM requis sur 8 et 10 Go de VRAM** pour le profil Qwen4 contexte 32K + vision CPU), ou un **Mac à puce Apple**
  (24 Go de mémoire minimum, 36 Go pour les modèles « 24 Go »).
- Cartes AMD (Windows et Linux), Intel Arc (Windows seulement) et Mac : prise en charge **expérimentale**.
  Sous Linux, une carte AMD tourne avec le moteur Vulkan (Mesa RADV) ; le moteur ROCm d'AMD est
  proposé en option (page IA locale, « Moteur »).
- 16 Go de RAM minimum (32 Go conseillés sur 12 Go, **32 Go obligatoires sur 8 et 10 Go de VRAM**) ; 40 Go d'espace disque libre (les modèles Qwen4 pèsent 28 à 33 Go avec leur table Engram partagée sur SSD ; les autres modèles pèsent 11 à 16 Go).
- Sur un Linux minimal, l'installateur indique les bibliothèques système à installer
  (libnss3, libasound2, libgomp1 sur Ubuntu).

| Système | Carte | État |
|---|---|---|
| Windows | NVIDIA | testé |
| Linux | NVIDIA | testé (Ubuntu 24.04) |
| Windows | AMD, Intel Arc | expérimental |
| Linux | AMD | testé (Arch Linux, RX 9070 XT, Vulkan ; ROCm en option) |
| macOS | Apple M1 et plus récents | expérimental (testé sur Mac mini M6 24 Go : 57 tok/s) |

Détails, modèles proposés et dépannage : [LISEZMOI.txt](LISEZMOI.txt).

### Vitesse mesurée : Linux, AMD Radeon RX 9070 XT 16 Go

Mesuré par un contributeur ([PR #3](https://github.com/Capetlevrai/ia-locale/pull/3)), réglage livré depuis la 0.3.18.
Ryzen 7 9800X3D, 32 Go de RAM, Arch Linux, Mesa RADV 26.3. Qwen4 35B-A3B 12 et 16 Go
(UD-IQ3_XXS), 64K de contexte, cache KV q8_0. Réglage automatique du plugin sur AMD + Linux :
vision sur le processeur, experts restants en mémoire épinglée, marge de 640 Mo (environ
5 couches sur 42 sur le processeur, contre 13 avant). Prompt de 16K tokens puis 1 500 tokens
écrits, 3 essais.

| Moteur | Lecture (tok/s) | Écriture (tok/s) | VRAM / mémoire partagée |
|---|---:|---:|---|
| **Vulkan** (automatique) | **2 298** | **90,1** | 15,1 / 1,8 Go (experts épinglés) |
| Vulkan + MTP | 1 887 | 81,7 | 15,6 / 2,5 Go |
| Vulkan, réglage précédent (vision sur la carte) | 1 244 | 71,7 | 14,7 / 0,1 Go |
| ROCm (option, réglage précédent) | 1 716 | 30,1 | 14,9 / 0,1 Go |

En usage réel (agents OMP lancés depuis Orca) : 87 à 92 tok/s en écriture, 1 930 à 2 060 en
lecture ; même réglage chargé par Paseo : 2 299 en lecture, 92,4 en écriture. Qualité inchangée : mêmes poids et même échantillonnage, perplexité identique
(2,3237) avec l'ancien et le nouveau réglage. Une capture d'écran se lit en 8 s environ
(1 024 tokens d'image). Le MTP reste coupé sur AMD, et Vulkan reste le choix automatique.

Ces chiffres viennent d'une seule carte et d'une seule configuration. Entre Vulkan et ROCm, le
plus rapide dépend du modèle de Radeon, du pilote et du système : essaie les deux (page IA
locale, « Moteur ») et garde celui qui va le plus vite chez toi.

### Vitesse mesurée : mise à jour MTP Qwen4 (7 déc. 2026) et Mac mini M6 24 Go

- **RTX 4090 (Windows, CUDA, llama.cpp b12977, 64K + vision, 4 prompts greedy)** : la mise à jour officielle des poids MTP d'Unsloth (`252c8a4e`) accélère tous les profils Qwen4 sans changer un seul token généré :
  - **24 Go (`UD-IQ4_XS`, réglages auto du plugin)** : 144,6 → **172,2 tok/s** (**+19,1 %**, acceptation 57,8 % → 69,5 %).
  - **16 Go hybride (`UD-IQ3_XXS`, ~13 couches CPU)** : 97,2 → **105,5 tok/s** (**+8,5 %**, +11,3 % vs sans MTP ; `draft=2` reste optimal en hybride).
  - **100 % GPU pur (`UD-IQ3_XXS`, 0 couche CPU)** : 180,3 → **194,4 tok/s** en `d2` (**+7,8 %**) et **196,3 tok/s** en `d3` (**+8,9 %**, +35,7 % vs sans MTP).
  - Pour les modèles Qwen4 déjà téléchargés, le plugin (0.3.20+) applique le patch **sur place** (~0,5–0,6 Go téléchargés avec vérification SHA-256) sans retélécharger les 17–20 Go.
- **Mac mini M6 24 Go (macOS, Metal, mémoire unifiée ~17,8 Go GPU)** : retour terrain avec le nouveau profil dédié **Qwen4 35B-A3B — Mac 24 Go (`UD-IQ2_S`, 13,1 Go + Engram SSD, texte seul sans vision, `-ngl 99 --fit off -c 65536`)** : **57 tok/s** en médiane en écriture (47–60), **566–595 tok/s** en lecture, 42/42 couches GPU, 14 s à froid. Avec le **LoRA non censuré AtomicChat (102 Mo, scale 1,8)** posé sur les mêmes poids : **52 tok/s** en écriture, 375 tok/s en lecture, 0 refus.

## Au quotidien

- **Choisir le modèle** : dans le panneau IA locale en bas à gauche de Paseo, ou dans la page
  IA locale. C'est le seul endroit où on le choisit ; le sélecteur de modèle de chaque agent
  affiche le nom du modèle chargé.
- **Libérer la carte graphique** (pour jouer) : bouton Arrêter du panneau. Le modèle se
  recharge tout seul au prochain message, et se décharge après 30 minutes sans utilisation.
- **Faire de la place sur le disque** : page IA locale, section Modèle, « Faire de la place ».
  Un modèle supprimé peut être retéléchargé.
- **Streamer** : le mode streamer s'active tout seul quand OBS, OBS Enhanced ou Streamlabs est
  ouvert au chargement du modèle. L'IA laisse de la VRAM libre, passe en priorité réduite et limite
  son contexte. Une RTX 4090 sous Windows a en plus un profil renforcé avec Muse 1.5 30B 24 Go,
  Swift Qwen4 24 Go, Mistral 5 Turbo et Mistral 5 Strata. L'interrupteur « Mode streamer » du panneau le force ou le
  coupe. Si un modèle est déjà chargé, « Appliquer » le recharge, après la réponse en cours. La page
  IA locale propose Automatique, Activé ou Désactivé.
- **Jouer en même temps** : mode « Budget VRAM » dans la page IA locale. Le budget s'ajuste tout seul
  si le modèle choisi en demande plus.
- **Si l'agent tourne en rond** : quand il répète plusieurs fois la même action, le plugin le
  prévient, puis arrête le tour et vous demande comment continuer.

## Mistral 5 avec le moteur Strata (Windows, NVIDIA)

Le modèle « Mistral 5 Strata » est un choix de plus, à côté des autres profils Mistral 5. Il utilise
[Strata](https://github.com/Niko1221/Strata) à la place de llama.cpp. Le plugin
télécharge le moteur et le modèle à la demande, vérifie leur empreinte et les garde dans son
dossier : rien n'est installé dans Windows.

- **Il faut** Windows, une carte NVIDIA RTX de 16 Go ou plus (24 Go conseillés), un pilote 580.65 ou
  plus récent et 32 Go de RAM.
- **Texte seulement** : il ne lit pas les images. Contexte de 64K.
- **Mesuré le 25 décembre 2026** : 126 à 130 tok/s sur une RTX 4090, 111 à 120 avec la place laissée
  à OBS (4 Gio de VRAM). Sur un portable RTX 5080 16 Go : 40 à 54 tok/s.
- **RAM** : le plugin règle la part de Strata selon la RAM libre. S'il en reste trop peu, il refuse de
  charger et demande de fermer des applications.
- **Licences** : la licence MIT ne couvre que le moteur Strata. Les poids et le brouillon DMTP5 dérivent
  de [Mistral 5 Nano](https://huggingface.co/mistralai/NemoChonk-Nano-95B-A7B-Preview), de Mistral AI, et
  suivent sa licence « Mistral 5 Ecosystem Open-Weight » : lis-la avant un usage professionnel.
- **Crédits** : compression GSQ-RCO des poids par
  [ISTA-DASLab](https://huggingface.co/ISTA-DASLab/NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-GGUF) ; brouillon
  DMTP5 par [le projet Strata](https://huggingface.co/strata-engine/NemoChonk-Nano-95B-A7B-Preview-Strata).

## Oh My Pi optimisé (économie de contexte)

Pour maximiser la mémoire utile et accélérer la première réponse (surtout sur les cartes 8 à 16 Go de VRAM), le plugin lance une version allégée d'**Oh My Pi `19.1.1`**, totalement isolée dans `%LOCALAPPDATA%\CapetLocal\omp` :

| Configuration (Tour 1, mesuré sur Qwen3.8 / Swift 1.5) | Avant (`OMP 18.8` stock) | Après (`OMP 19.1.1` allégé) | Gain |
| --- | ---: | ---: | ---: |
| **Base OMP (sans MCP, dossier propre)** | 8 300 tokens | **5 511 tokens** | **-2 789 tokens (-33,6 %)** |
| **Avec Playwright MCP coché (dossier propre)** | ~9 200 tokens | **~6 450 tokens** | **~-2 750 tokens (-30 %)** |

**Ce qui est réglé automatiquement (`capet-local/index.server.ts` et `capet-local/server/omp.ts`) :**

- **8 outils essentiels conservés** (`--tools read,bash,edit,write,grep,glob,web_search,ask`) + les MCP cochés dans l'interface IA locale (ex. Playwright, Chrome DevTools, Context7).
- **Outils lourds ou inadaptés au mono-GPU retirés** : `--no-lsp`, `--no-extensions`, `task` / `wait` (sous-agents qui font la queue sur un `llama-server` mono-slot), `eval`, `todo`, `debug`, `astEdit`, navigateur interne `browser`, `find`, télémétrie et `cacheWarming`.
- **Isolation MCP et découvertes externes** : `mcp.enableProjectConfig: false`, `tools.commandNotices: false` et blocage des providers tiers (`claude`, `codex`, `cursor`, `gemini`, `opencode`, `windsurf`, `cline`, `vscode`, `claude-plugins`, `agent-plugins`, `mcp-json`, `omp-plugins`, `agents`) pour qu'aucun MCP ou skill installé ailleurs sur le PC ne vienne gonfler le contexte en silence.
- **Indicateur de contexte recalibré** : `OMP_BASE_TOKENS` passé de `8300` à `5500` dans `capet-local/server/catalog.ts`.

## Conseil : raisonnement « High » au minimum avec Muse et Swift Qwen4

Avec **Muse Glimmer 1.5** et **Swift Qwen4 35B**, choisis le niveau de raisonnement **High** (Élevé)
ou plus dans le sélecteur de l'agent, surtout pour du code. En **Low** et en **Medium**, nos résultats
étaient trop aléatoires pour être satisfaisants : avec la même demande, un jeu marchait et le suivant
non.

Mesuré le 24 décembre 2026 sur une RTX 4090, avec l'agent de démo du mode streamer. Même demande à
chaque essai (« Fais un jeu Tetris moderne. »), puis un testeur automatique joue à chaque jeu :
déplacements, rotations, lignes effacées, fin de partie et relance.

| Raisonnement | Muse Glimmer 1.5 30B | Swift Qwen4 35B |
| --- | ---: | ---: |
| Low | 3 réussis sur 5 (25 à 56 s) | 2 sur 5 (28 à 86 s) |
| Medium | 3 sur 5 (29 à 63 s) | niveau non proposé |
| **High** | **14 sur 15** (36 à 118 s) | **9 sur 10** (33 à 86 s) |

High prend souvent un peu plus de temps, mais évite de devoir recommencer. Ce n'est pas une garantie :
un jeu raté reste possible. Les séries Low et Medium sont courtes (5 essais) et un seul type de
demande a été noté ainsi. Le niveau au-dessus, xHigh, n'a pas été mesuré dans cette série.

## Conseil : désactiver OpenCode dans Paseo

IA locale fonctionne avec **Oh My Pi**, pas avec OpenCode. Si OpenCode est installé sur le PC, Paseo
le démarre quand même en arrière-plan pour vérifier sa disponibilité, dans les dossiers de sa barre
latérale. OpenCode y lance alors les serveurs MCP de sa propre configuration (navigateur, Blender,
contrôle de la souris...) et les garde ouverts.

Mesuré le 24 décembre 2026 (Windows 11, 32 Go de RAM, Paseo 0.22.2, 3 serveurs MCP actifs dans
OpenCode) :

| Dossiers chargés par OpenCode | Processus | Mémoire réservée |
| ---: | ---: | ---: |
| 56 | 898 | 19,5 Go |
| 94 | 1 505 | 32,3 Go |

C'est un cas extrême, avec beaucoup de dossiers de test, mais le coût augmente avec chaque dossier.
Cette mémoire manque ensuite au modèle : faute de mémoire virtuelle, Windows n'a laissé que 10 Go de
la carte au moteur au lieu de 19, avec une écriture plus lente. Les agents Oh My Pi restés ouverts
comptaient aussi dans ce total (environ 0,6 Go chacun).

**À faire si OpenCode ne sert pas dans Paseo :** dans les réglages de Paseo, liste des agents
(providers), désactiver **OpenCode**, puis redémarrer Paseo. OpenCode reste installé et utilisable en
dehors de Paseo, et se réactive au même endroit. Archiver aussi les conversations et les dossiers qui
ne servent plus.

## Autres moteurs suivis

Le plugin tourne sur llama.cpp, sauf Mistral 5 (Ortaria ou Strata) et Muse sur RTX 50 (Basalt). On suit et on mesure quatre moteurs (Strata, PolyStrata,
Basalt, Maya) pour savoir si l'un d'eux mérite d'être proposé en option : compatibilité
matérielle, mesures face à llama.cpp et prochains essais sont dans [MOTEURS.md](MOTEURS.md).
Strata est proposé dans le plugin pour Mistral 5. Basalt l'est pour Muse sur les cartes RTX 50, et
recommandé sur celles de 16 Go. Les deux autres ne sont pas installés par le plugin.

## Mettre à jour, désinstaller

- **Mettre à jour** : télécharge le nouvel installateur et lance-le. Il remplace le plugin sans
  retélécharger les modèles. L'écran IA locale affiche la version installée et prévient quand
  une nouvelle version existe.
- **Désinstaller sous Windows** : ouvre `%LOCALAPPDATA%\CapetLocal` et double-clique sur
  `Desinstaller.cmd` (il demande si tu veux garder les modèles).
- **Désinstaller sous Mac et Linux** : `bash CapetLocal-Setup.sh --uninstall`
  (`--keep-models` garde les modèles). En mode `--orca`, il retire aussi le service
  `capet-local`, la commande `omp` de l'IA locale et `ia-locale`.

Paseo, Bun et Node.js restent installés : ils servent à d'autres choses.

## Sans Paseo (Linux, optionnel)

Paseo reste la façon conseillée d'utiliser l'IA locale. Si tu travailles déjà avec un autre outil
qui lance l'agent Oh My Pi (par exemple [Orca](https://orca.dev)), ou directement dans un terminal,
`bash CapetLocal-Setup.sh --orca` installe tout sauf Paseo. Le plugin tourne en service
utilisateur systemd (`capet-local/standalone/serve.ts`, qui joue le rôle de l'hôte Paseo :
réglages lus dans `CapetLocal/settings.json`), sur la même passerelle `127.0.0.1:8190`.
La commande `omp` (`~/.local/bin/omp`) est la commande exacte de l'agent « IA locale » de
Paseo : tout ce qui lance `omp` tourne alors sur le modèle local. `ia-locale`
affiche l'état et la vitesse, et libère la VRAM (`ia-locale stop`).

- **Installer** : `bash CapetLocal-Setup.sh --orca`, puis lance `omp` (ou un agent « OMP » dans Orca). Un `omp`
  déjà présent qui ne vient pas de l'IA locale n'est jamais remplacé.
- **Réglages** : `~/.local/share/CapetLocal/settings.json`, au format `{ "version": 1, "values": { … } }`
  avec les mêmes clés que la page IA locale (`modelId`, `contextMode`, `vramBudgetGb`, `backend`,
  `mcp`…). Relus tout seuls, appliqués au prochain chargement du modèle.
- **Au quotidien** : `ia-locale status` (modèle, contexte, VRAM), `ia-locale speed` (vitesse),
  `ia-locale stop` (libère la carte ; le modèle revient au prochain message), `ia-locale logs`.
- **Connexion à distance (SSH)** : `loginctl enable-linger` une fois, pour que le service tourne sans
  session ouverte.
- Le plugin ne peut tourner qu'à un endroit à la fois (port 8190) : Paseo **ou** le service.

## Code source

Tout ce que l'installateur exécute est ici, en clair :

| Chemin | Rôle |
|---|---|
| `install.ps1` | Installation Windows en 7 étapes (Paseo, carte graphique, mémoire, Oh My Pi, Node.js, plugin, moteur et modèle) |
| `install.sh` | Même installation pour Linux et Mac (et désinstallation avec `--uninstall`, sans Paseo avec `--orca`) |
| `uninstall.ps1`, `Desinstaller.cmd` | Désinstallation sous Windows |
| `setup/Setup.cs` | Petit programme qui embarque `install.ps1` et le plugin dans `CapetLocal-Setup.exe` |
| `setup/unix-header.sh`, `setup/install-helper.mjs` | En-tête et assistant de `CapetLocal-Setup.sh` |
| `build-setup.ps1` | Construit `CapetLocal-Setup.exe` et `CapetLocal-Setup.sh` à partir de ces fichiers |
| `capet-local/` | Le plugin Paseo : détection de la carte, téléchargement du moteur et des modèles, réglages, passerelle locale |
| `capet-local/server/catalog.ts` | Liste des modèles, d'où ils sont téléchargés, leur empreinte SHA-256 et la VRAM qu'ils demandent |
| `capet-local/server/gateway.ts` | Passerelle locale entre l'agent et le moteur |
| `capet-local/standalone/` | Le plugin sans Paseo (mode `--orca`) : hôte minimal, commande `ia-locale` |

L'installateur ne télécharge que depuis les sources officielles : Paseo (paseo.sh), llama.cpp
(ggml-org sur GitHub), Bun (bun.sh) puis Oh My Pi (registre npm), Node.js (winget ou nodejs.org)
et les modèles sur Hugging Face (taille et empreinte SHA-256 vérifiées après téléchargement).
Le moteur et la passerelle du plugin n'écoutent qu'en local (`127.0.0.1`). La passerelle refuse
les requêtes venant d'un navigateur, et le moteur exige une clé que seule la passerelle connaît :
une page web ouverte sur ton PC ne peut ni utiliser ni piloter l'IA locale. Le plugin interroge
GitHub deux fois par jour au plus pour savoir si une nouvelle version existe ; rien d'autre ne sort.

Pour reconstruire les installateurs sous Windows : `powershell -ExecutionPolicy Bypass -File .\build-setup.ps1`.

## Mémoire et conversations ouvertes

Chaque conversation « IA locale » active a son propre agent en arrière-plan. Même quand il ne fait
rien, il réserve environ **0,6 Go** de mémoire (mesuré le 24 décembre 2026 sous Windows). Avec des
dizaines de conversations lancées dans la même heure, la mémoire de Windows peut manquer et le
modèle obtenir moins de place sur la carte graphique.

- **Ce qui se fait tout seul** : Paseo arrête l'agent d'une conversation après une heure sans
  activité et garde la conversation dans la liste. Envoie un message pour la reprendre, avec son
  historique. Rouvrir une conversation peut aussi relancer son agent. C'est l'option
  « Libérer les agents inactifs » des réglages de Paseo, activée par défaut : laisse-la activée.
- **Ce que fait le plugin** : quand le modèle ou son contexte change, il recharge seulement les
  agents encore actifs et au repos. Il ne relance pas ceux que Paseo a déjà arrêtés et ne ressort
  pas les conversations archivées.
- **Pour libérer la mémoire sans attendre** : archive les conversations dont tu n'as plus besoin.
  Leur agent s'arrête aussitôt.

## Un souci ?

Ouvre une [issue](https://github.com/Capetlevrai/ia-locale/issues) avec ton système, ta carte
graphique et le fichier `CapetLocal/logs/llama-server.log` (dans `%LOCALAPPDATA%` sous
Windows, `~/.local/share` sous Linux, `~/Library/Application Support` sur Mac).
