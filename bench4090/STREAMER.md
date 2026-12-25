# Démonstration sur OBS Enhanced et Paseo

Dans IA locale, section « Mémoire de travail », laisser **Mode streamer** sur Automatique (il s'active quand OBS est ouvert au chargement) ou choisir Activé, sélectionner Muse Glimmer 1.5 30B 24 Go (officiel ou non censuré), Swift Qwen4 24 Go ou Mistral 5 Turbo Ortaria, puis appliquer. Ouvrir une conversation. Attendre la fin de la réponse avant de sélectionner l’autre modèle et d’appliquer. Une seule instance du moteur occupe la carte à la fois. Un changement implique de relire les poids et les instructions de la conversation.

Sur toutes les machines, le mode garde de la VRAM libre, réduit la priorité, plafonne le contexte automatique à 65 536 tokens et coupe les graphes CUDA. La suite décrit le profil renforcé, qui cible Windows et la RTX 4090. Il conserve les contextes manuels plus petits et limite le contexte à 65 536 tokens. Le mode Budget VRAM garde son fonctionnement habituel et désactive le profil matériel. Les autres modèles n'ont que les réglages communs.

Exception : hors du profil renforcé (autre carte, mode Budget VRAM, ou repli automatique faute de VRAM libre), Mistral 5 Turbo Ortaria garde son contexte de 131 072 tokens, le réglage avec lequel il a été mesuré. C'est le nombre d'experts en VRAM qui baisse pour laisser de la place à OBS. Un contexte manuel plus petit reste respecté. Avec le profil renforcé, il est à 65 536 tokens comme les autres.

- Le moteur demande une priorité CPU et GPU réduite. La vérification de la classe WDDM est inscrite dans le journal du moteur. OBS reste inchangé.
- Après arrêt du moteur précédent, une lecture indisponible ou inférieure à 20 Gio de VRAM libre bloque le chargement si le mode est sur Activé. En Automatique, seuls les réglages communs s'appliquent. Cette mesure ponctuelle ne garantit aucune réserve pendant toute la session.
- Muse conserve DFlash-2 en mode automatique si le brouillon est installé. Température par défaut de 0,6 avec DFlash, micro-lots de 128 et démarrage CUDA sans échauffement.
- Mistral conserve MTP en automatique, limite le cache à 5 000 experts, utilise des lots de 512 et reporte la préparation de la vision. Sous 28 Gio de RAM disponible, les experts sont lus à la demande sur SSD. Un long prompt peut alors être très lent.

**Agent de démo — fichiers** est un choix séparé pour IA locale. Après application, ouvrir une nouvelle conversation. Le profil conserve les outils de lecture, édition et création de fichiers avec leurs schémas d’origine. Le terminal, la recherche web, les compétences et les MCP sont écartés pour réduire le prompt. Les messages et l’historique sont conservés. Ce profil ne constitue pas un bac à sable. Travailler dans un dossier dédié à la démo.

Pour retrouver tous les outils, décocher Agent de démo, appliquer et ouvrir une nouvelle conversation. Pour revenir au fonctionnement habituel, passer Mode streamer sur Désactivé, appliquer et ouvrir une nouvelle conversation. Les graphes CUDA restent alors coupés tant qu'OBS est ouvert au chargement. Par défaut, le mode est sur Automatique et l'agent de démo désactivé. Aucun changement de collection, de filtre audio ou de profil OBS n’est requis.

## Muse avec DFlash-2 · vérification du 24 décembre 2026

Sur cette RTX 4090, l’agent de fichiers a créé stats.ts puis modifié la fonction loss dans le même fil Paseo. Cinq cas ont été vérifiés avec Bun par version. Le contexte était de 65 536 tokens, la vision sur CPU, la température de 0,6 et l’effort faible. OBS Enhanced était ouvert sur ZOWIE, aperçu désactivé. La vérification caméra a montré « NO SIGNAL » avant les essais. Aucun encodage n’était actif pendant ces mesures. Ces chiffres ne valident donc pas un live.

| Moteur et option | Création depuis l’arrêt | Modification | Alertes NVIDIA Audio Effects |
|---|---:|---:|---:|
| llama.cpp b13494 initial | 17,08 s | 1,51 s | 1 |
| Même moteur avec mmap | 22,18 s | 1,49 s | 1 |
| Même moteur avec lot de 256 | 13,29 s | 1,56 s | 1 |
| Ortaria Glimmer | 12,38 s | 1,47 s | 1 |
| Ortaria sans graphes CUDA | 18,98 s | 1,70 s | 0 |
| llama.cpp sans graphes CUDA, première passe | 13,64 s | 1,50 s | 0 |
| llama.cpp sans graphes CUDA, seconde passe | 14,89 s | 1,24 s | 0 |

Le profil retenu conserve llama.cpp et désactive les graphes CUDA uniquement dans le processus Muse en mode streamer. Le démarrage du premier moteur Muse évite une attente fixe de 1,5 s. Les changements de modèle la conservent. Le cache disque de Windows n’a pas été purgé. Les écarts de temps peuvent donc varier. Une réapplication identique du profil via la passerelle locale a conservé le PID et pris 0,05 s. Changer de modèle implique toujours un chargement complet.

## Démarrage rapide et Tetris en une demande · 24 décembre 2026

Demande envoyée telle quelle : « fait un jeu Tetris jouable sur navigateur ». Chaque jeu a été ouvert dans Chrome et testé au clavier.

| Profil | Jeux sans défaut bloquant | Durée |
|---|---:|---:|
| Ancien profil, édition par numéros de ligne, effort faible (enregistré par OBS) | 0 / 1 | 53 s moteur éteint |
| Édition par texte, efforts faible et moyen, sans vérification | 4 / 6 (dont un avec erreur au chargement) | 19 à 36 s moteur chargé |
| Édition par texte, vérification Chrome, effort faible | 5 / 5 | 31 à 36 s chargé, 40 s moteur éteint |

Profil retenu pour Muse en mode streamer :

- Poids lus directement sur le SSD (`--load-mode dio`). Chargements relevés : 6,8 s, 14,6 s et 6,9 s, contre 10,2 s pour l’ancien réglage sur un essai. Le second a eu lieu pendant l’enregistrement OBS, comme le troisième. L’écart n’est pas expliqué.
- Effort « Élevé » par défaut depuis les mesures ci-dessous (« Faible » auparavant). Les autres restent sélectionnables.

Agent de démo — fichiers :

- Édition par remplacement de texte. Avec les numéros de ligne, Muse a écrasé une accolade.
- Après chaque écriture d’une page HTML, `page-check.mjs` l’ouvre dans un Chrome ou Edge invisible sans GPU, clique sur le bouton de démarrage, presse quelques touches et ajoute les erreurs JavaScript au résultat de l’outil. Environ 2 s par écriture. Sans Chrome ni Edge, l’étape est ignorée.

La vérification ne détecte pas les défauts visuels : un aperçu de pièce vide et un score rafraîchi en retard sont passés. Dernier enregistrement 1440p60 : aucune image perdue ni alerte audio signalée sur 66 s, mais caméra Elgato en « NO SIGNAL ». La charge réelle de la caméra reste à valider.

## Niveau de raisonnement et faux live · 24 décembre 2026

Demande : « Fais un jeu Tetris moderne. » Chaque jeu est joué par un testeur automatique (rotations, pose, lignes, fin de partie, relance).

| Effort | Muse | Swift Qwen4 IQ4_XS |
|---|---:|---:|
| Faible | 3 / 5 (25 à 56 s) | 2 / 5 (28 à 86 s) |
| Moyen | 3 / 5 (29 à 63 s) | non proposé |
| Élevé | 14 / 15 (36 à 118 s) | 9 / 10 (33 à 86 s) |

Moteur éteint, il est prêt en 7 à 10 s avec Muse et en 10 à 11 s avec Swift.

Quand une page se bloque, la vérification Chrome indique maintenant les lignes en cours d'exécution. Avant cela, Muse a passé plus de 3 minutes à chercher une boucle infinie.

Faux live final : enregistrement OBS 1440p60 HEVC, fenêtre animée à l'écran, effort élevé, changement de modèle sans recharger le plugin. Swift, casse-briques : 68 s. Muse, Tetris : 81 s, validé par le testeur. 1 image en retard au rendu et 1 à l'encodage sur environ 10 200, une alerte NVIDIA Audio Effects de 29 ms, 1,7 Gio de VRAM libre au minimum. L'écriture tombe à 90 tok/s avec Muse et 72 tok/s avec Swift, soit environ moitié moins que sans enregistrement. Non couverts : diffusion réelle en ligne, caméra (« NO SIGNAL »), voix au micro, jeu vidéo lancé en même temps.
