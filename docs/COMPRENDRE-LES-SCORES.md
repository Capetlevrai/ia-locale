# Comprendre les scores du Local LLM Leaderboard

Source : [OpenEvals/local-llm-leaderboard](https://huggingface.co/spaces/OpenEvals/local-llm-leaderboard),
sa [méthodologie](https://huggingface.co/spaces/OpenEvals/local-llm-leaderboard/blob/main/methodology.html)
et ses fichiers `index.json`, `results.json`, `tb21.json`, `tb41.json` et `ties.json`.
Relevé du 25 décembre 2026 (données du 24 décembre, index v0.1 « preview »). Les chiffres peuvent bouger.

## Comment la note est calculée

Le modèle travaille seul, comme un agent, et on compte les tâches réussies.

`note = (DeepSWE + Terminal-Bench 2.1) / 2`

| Épreuve | Ce que le modèle doit faire | Tâches | Poids |
|---|---|---|---|
| DeepSWE | Corriger un bug ou ajouter une fonction dans un vrai projet open source, sans Internet | 113 | 50 % |
| Terminal-Bench 2.1 | Travailler dans un terminal Linux : compiler, déboguer, administrer, traiter des données | 88 | 50 % |

- **Correction automatique** : des tests vérifient le résultat. Aucune IA ne juge.
- **Mêmes conditions** : agent Pi 1.10.0, contexte de 262 144 tokens, réglages conseillés par la fiche du modèle,
  raisonnement par défaut (`xhigh` pour Muse 1.5).
- **Temps** : 2,5 fois la limite normale de chaque tâche. Manquer de temps, de contexte ou de place pour répondre
  compte comme un échec.
- **Pannes** : si la panne vient de leur côté, la tâche est relancée, puis retirée du calcul si elle échoue encore.
- **Essais** : de 1 à 3 selon la ligne, avec une moyenne par tâche.

Exemple, Muse UD-Q5_K_M : 69,9 en DeepSWE et 78,4 en Terminal-Bench, soit 74,15.

### Ce que la note ne dit pas

- **La vitesse sur ton PC** : les tests tournent sur des cartes H200 ou RTX PRO 6000. La vitesse ne compte pas dans la note.
- **Le français, la vision ou la discussion** : ils ne sont pas notés.
- **La comparaison avec les fiches des modèles** : les 74,1 annoncés par Meta en DeepSWE viennent d'un autre agent
  (mini-swe-agent). Ils ne se comparent pas à ce tableau.

### Lire la marge d'erreur

Chaque note a une marge d'environ ±5 à 7 points. Pour savoir si un modèle en bat vraiment un autre, il faut regarder
`ties.json`, qui les compare sur les mêmes tâches : `ahead` veut dire « devant », `tied` « pas départagés ».

## Muse Glimmer 1.5 : pourquoi le Q5 est-il si bien classé ?

| Rang | Version | Note | DeepSWE (chaque essai) | Terminal-Bench 2.1 (chaque essai) | Fichier |
|---|---|---|---|---|---|
| 6 | Q8_0 | 74,95 | 73,5 / 67,0 / 66,7 | 80,7 / 81,4 | 29,6 Go |
| 7 | **UD-Q5_K_M** | **74,15** | 69,9 | 78,4 | 19,2 Go |
| 9 | NVFP4 (llama.cpp) | 72,35 | 67,0 / 70,3 | 75,9 | 16,4 Go |
| 10 | NVFP4 (vLLM) | 71,95 | 65,5 | 78,4 | non indiqué |
| 11 | **UD-Q4_K_XL** | **71,4** | 67,0 / 69,0 / 67,6 | 74,7 / 75,0 | 15,7 Go |

### 1. Le Q5 et le Q4 ne partent pas du même modèle

Meta publie l'original (BF16) et des versions 4 bits **réentraînées** pour supporter la compression (QAD).

- **UD-Q4_K_XL** est la conversion presque exacte de la version 4 bits réentraînée par Meta.
- **UD-Q5_K_M** est fabriqué par Unsloth à partir de l'original.

« Optimisé pour le 4 bits » veut dire que le 4 bits perd peu, pas qu'il dépasse l'original. Meta annonce
d'ailleurs 2,0 % de perte moyenne pour son INT4 et 1,3 % pour son NVFP4.

### 2. Le Q5 reste plus proche de l'original

Mesures d'Unsloth par rapport à l'original :

| Version | Même mot choisi que l'original | Écart moyen (KLD, plus bas = mieux) |
|---|---|---|
| Q8_0 | 98,60 % | 0,0054 |
| UD-Q5_K_M | 96,96 % | 0,0142 |
| UD-Q4_K_XL | 91,21 % | 0,0668 |

Le Q4 répond donc plus souvent différemment, mais pas forcément moins bien : son écart est près de 5 fois plus
grand, pour moins de 3 points de moins au classement.

### 3. L'écart est trop petit pour conclure

- Q5 et Q4 sont séparés de 2,75 points. `ties.json` ne les départage pas : le premier modèle nettement derrière le Q5
  est au rang 18.
- Le Q5_K_M n'a eu **qu'un essai** par épreuve. Le Q4 en a eu trois en DeepSWE et deux en Terminal-Bench.
- Un même fichier varie beaucoup : le Q8 va de 66,7 à 73,5 en DeepSWE.
- Le **UD-Q5_K_XL**, plus gros que le Q5_K_M, fait 66,7 en DeepSWE (108 tâches notées, résultat incomplet) et 77,3 en
  Terminal-Bench. Il n'est pas encore classé.
- Sur Terminal-Bench 4.1 (50 tâches, hors note), **le Q8 et le Q4 sont à égalité : 29,0**. Le Q5 n'y figure pas.

**Conclusion** : le Q5 est probablement un peu meilleur, ce qui est logique, mais ce tableau ne le prouve pas.

## Sur une RTX 4090

| | UD-Q4_K_XL | UD-Q5_K_M |
|---|---|---|
| Mémoire carte minimale selon le tableau, contexte 262K | 20,0 Go | 23,2 Go |
| Estimation avec un contexte de 64K et le petit modèle DFlash-2 | environ 19,3 Go | environ 22,5 Go |

La deuxième ligne est **un calcul, pas une mesure** : mémoire du contexte réduite en proportion, plus 1,9 Go pour DFlash-2.

- **En stream** : garder le Q4. Il laisse environ 3 Go de plus à OBS, à Windows et au jeu.
- **Hors stream** : le Q5_K_M vaut un essai. Il n'a pas encore été testé avec ce plugin.
