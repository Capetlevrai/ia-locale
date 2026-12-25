# RTX 4090 · essais du 24 décembre 2026

Windows, 9800X3D, 32 Gio de RAM. Les variantes expérimentales ne modifient ni le mode auto, ni les budgets manuels, ni les réglages avec OBS ou Streamlabs détecté au chargement. Aucun téléchargement automatique.

## Activer les essais dans cette branche

Utiliser le plugin de cette branche, fermer Paseo puis définir dans le processus qui lance Paseo la variable du modèle choisi. Retirer la variable et relancer pour revenir au moteur standard. Avec le contexte manuel de 65 536 tokens, sur une RTX 4090 sous Windows uniquement, les choix sont les suivants.

- Fichier vide `glimmer-4090.enabled` dans le dossier CapetLocal, sans variable, pour Muse 24 Go UD-Q4_K_XL avec DFlash‑2, vision sur CPU ou désactivée. Au moins 20 500 Mio de VRAM libre à 65 536 tokens. Supprimer le fichier pour revenir à llama.cpp. Le programme cherche `runtime/glimmer-72a7e38-sm89/llama-server.exe` sous CapetLocal. Sur une machine équipée de Visual Studio 2022, CUDA 13.1, CMake, Ninja et Git, lancer `./build.ps1 -WorkDir D:\glimmer-build` depuis un Developer PowerShell x64, avec un chemin de travail neuf. La compilation cible cette machine. Laisser les DLL CUDA dans le PATH. Le cache Q4_1 et les noyaux approchés peuvent changer les réponses. Le test de vision se limite au chargement du projecteur.
- `CAPET_MISTRAL_4090=1` pour Mistral 5 Turbo Ortaria v2 avec MTP. Avec au moins 23 200 Mio libres, le moteur passe les deux lots de lecture à 2 048 et limite le cache à 6 000 experts pour conserver de la marge. Le profil 6 200 a été plus rapide mais ne laissait que 1 093 Mio au terme du dernier tour. Un échec mémoire rétablit les lots de 512 au prochain essai.

## Muse

Les SHA-256 de la cible et du draft [Ortaria](https://huggingface.co/OrtariaCore/Glimmer-3090-GGUF) correspondent à ceux du catalogue. Le [fork Ortaria](https://github.com/OrtariaCore/Glimmer-3090/tree/72a7e381cdda2b483f7835f96ecaaf4a25c99727) requiert un correctif MSVC inclus ici. Vérification de l'arbre DFlash‑2 à 15 nœuds activée. Le fork utilise des lots de 2 048, un cache global Q4_1 et une fenêtre glissante F16. Les deux versions officielles utilisent Q8_0 et des lots de 512. [Strata 0.2.41](https://github.com/Niko1221/Strata/releases/tag/v0.2.41) utilise son moteur 0.1.93 CUDA 12, avec cache FP16 et prélecture FP8 automatique sur cette carte. Les essais comparent les configurations complètes.

| Variante | Débit total, tok/s | Deuxième passe | Lecture de 6 633 tokens, ms | Min. libre relevé, Mio |
|---|---:|---:|---:|---:|
| b13494 installé | 83,8 | 83,7 | 2 213 | 5 618 |
| [b13683](https://github.com/ggml-org/llama.cpp/releases/tag/b13683) | 83,8 | — | 2 231 | 5 660 |
| Strata K7 | 100,1 | — | 1 772 | 4 962 |
| Strata K15 | 102,9 | 102,6 | 1 816 | 4 945 |
| Ortaria | 120,8 | 120,8 | 1 503 | 4 444 |

Voir [mesures par demande](muse.csv). Quatre requêtes indépendantes après échauffement, mêmes tokens en entrée, 256 tokens générés chacune, température 1, top_p 0,95, top_k 64, graine 42. Débit global = 1 024 divisé par la somme des durées côté client. Le chargement et les commandes de mesure sont exclus. Le premier essai ignorait EOS sur llama.cpp, le second autorisait l'arrêt naturel. Les quatre requêtes ont atteint 256 dans chaque cas. Strata utilise les entrées standard et aucune vision, llama.cpp passe par HTTP avec projecteur CPU. Les textes produits diffèrent. Aucun score de qualité général ne peut être déduit de ce test.

## Reproduire

Depuis un répertoire de travail distinct, avec Python, requests et tokenizers, installer les binaires portables de Strata à sa racine et décompresser llama.cpp CUDA 12.4 et ses DLL dans `latest`. Le fork se trouve dans `build/bin`. Les scripts ciblent le dossier Windows standard de CapetLocal. Utiliser un port 8198 libre. Les journaux locaux remplacent ceux du même nom.

- `python chemin/muse.py base new strata15 strata7 ort` génère les entrées via le tokenizer de b13494 avant les autres essais.
- `bun chemin/smoke.ts` vérifie le lancement depuis le plugin sur le port 18191 avec un adaptateur local pour les API de processus de Paseo. Tests réussis sur deux tours (391 puis 400, 160 tokens réutilisés) et sur la demande d'appel get_weather pour Paris, sans exécution externe. Avec `--turbo`, le test a aussi confirmé les 6 000 experts, les lots de 2 048 et les réponses 391 puis 400 sur Mistral.
- `python chemin/mistral.py 131072-6200-512-2 65536-6200-512-2 65536-6200-2048-2 65536-6000-2048-2` teste contexte, experts, lot, profondeur MTP. Les essais en flux ont été ajoutés après les trois premières mesures.
- `python chemin/compact.py D:/MUSE-Strata-Test 65536` requiert Compact, DMTP5 et leur tokenizer dans le dossier indiqué. `python chemin/mistral.py new` cible le Q3_K_M AtomicChat sur b13683.

## Mistral 5 Nano

Même série de demandes, température 0. Les trois demandes courtes (Python, français, TypeScript) épuisent le plafond de 256 tokens en raisonnement. Le débit médian inclut la lecture et ne mesure pas les mots visibles. Le document comporte environ 5 740 tokens. La quantité attendue pour l'entrée 217 est 85, retrouvée par toutes les configurations ayant terminé. Une seule passe par configuration.

| Moteur | Contexte | Experts / lot | Chargement | Médiane courte | Lecture du document | Jusqu'à la réponse complète |
|---|---:|---:|---:|---:|---:|---:|
| Ortaria v2 | 128K | 6 200 / 512 | 29,4 s | 69,1 tok/s | 9,43 s | 15,67 s |
| Ortaria v2 | 64K | 6 200 / 512 | 32,4 s | 61,4 tok/s | 9,71 s | 16,38 s |
| Ortaria v2 | 64K | 6 200 / 2 048 | 30,1 s | 79,2 tok/s | 3,43 s | 7,16 s |
| Ortaria v2 | 64K | 6 000 / 2 048 | 28,8 s | 71,2 tok/s | 4,07 s | 8,00 s |
| Strata Compact DMTP5 | 8K | gestion Strata | 61,2 s | 102,4 tok/s | 1,54 s | 2,08 s |
| Strata Compact DMTP5 | 64K | gestion Strata | 30,8 s | 99,3 tok/s | 1,50 s | 2,05 s |

Le [code Ortaria](https://github.com/OrtariaCore/NemoChonk-3090/tree/0e5dd47343c036327d739e5225ab9368e63d2cbc) est à la même révision que la copie locale utilisée comme référence. Avec 6 000 experts, sur quatre requêtes de code en flux avec 1 024 tokens autorisés, premier contenu visible en 2,27 à 2,92 s et réponse de 517 caractères en 3,41 à 4,08 s. Les réglages low et none ont généré la même longueur. Le cache et l'ordre des essais peuvent influencer le résultat.

Strata utilise des poids Compact différents, sans projecteur dans ce test et avec un format de dialogue plus court. Sa compatibilité avec les outils, la vision et Paseo reste à valider. Sur llama.cpp b13683 et AtomicChat Q3_K_M à 64K, la première demande de code a atteint 21,3 tok/s. Arrêt anticipé pendant la suivante avec seulement 294 Mio de RAM physique disponible. Cette variante reste hors classement.

## OBS Enhanced

Copie portable du commit 7cd5bb9e4, scène de test avec sources factices, aperçu désactivé, enregistrement local NVENC HEVC P5 2 560 × 1 440 à 60 images/s. Aucun envoi en direct. Trois intervalles successifs, chargement du modèle inclus dans les compteurs de rendu.

| Intervalle | Images en retard au rendu | Débit global des quatre requêtes |
|---|---:|---:|
| Sans IA | 0 / 480 | — |
| b13494 | 3 / 1 971 | 67,8 tok/s |
| Ortaria Muse | 5 / 933 | ≈ 98,7 tok/s |

Le journal complet inclut le démarrage et les transitions. Il indique 11 images en retard au rendu et 10 sur 3 687 sautées à l'encodage. Trois retards GPU de 71 à 85 ms ont suspendu ponctuellement le traitement audio NVIDIA. Les compteurs d'encodage par intervalle étaient indisponibles. Ce court essai sans jeu ne garantit pas la stabilité en diffusion.
