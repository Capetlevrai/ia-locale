#!/usr/bin/env bash
# Installe « IA locale (Capet Local) » sur un Mac (puce Apple) ou un PC Linux, de zéro
# jusqu'au modèle prêt. Équivalent de install.ps1 (Windows). Chaque étape vérifie avant
# d'agir et peut être relancée sans risque :
#   1. Paseo (téléchargé et installé s'il manque, service démarré)
#   2. Carte graphique (Linux : NVIDIA moteur CUDA, AMD moteur Vulkan ; Mac : moteur Metal)
#   3. Mémoire et dossier des données
#   4. Bun + Oh My Pi (l'agent)
#   5. Node.js (outils navigateur de l'agent)
#   6. Plugin IA locale, copié et activé dans Paseo
#   7. Moteur llama.cpp + modèle conseillé, chargé, agent « IA locale » ajouté à Paseo
# Aucun droit administrateur nécessaire.
#
#   bash install.sh                               # tout installer
#   bash install.sh --data-dir /mnt/data/Capet    # moteur et modèles ailleurs
#   options : --no-model  --skip-node  --unattended
#   bash install.sh --uninstall                   # tout retirer (--keep-models garde les modèles)
#   bash install.sh --orca                        # sans Paseo, pour Orca (Linux) : le plugin tourne en
#                                                 # service utilisateur et la commande omp utilise l'IA locale
set -uo pipefail

OMP_VERSION="19.1.1"
MIN_BUN="1.4.4"    # OMP 19.1.1 declares engines.bun >= 1.4.4.
PLUGIN_ID="capet-local"
GATEWAY="http://127.0.0.1:8190"
STEPS=7
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

DATA_DIR=""; NO_MODEL=0; SKIP_NODE=0; UNATTENDED=0; UNINSTALL=0; KEEP_MODELS=0; ORCA=0
while [ $# -gt 0 ]; do
  case "$1" in
    --data-dir) DATA_DIR="${2:-}"; shift ;;
    --data-dir=*) DATA_DIR="${1#*=}" ;;
    --no-model) NO_MODEL=1 ;;
    --skip-node) SKIP_NODE=1 ;;
    --unattended) UNATTENDED=1 ;;
    --uninstall) UNINSTALL=1 ;;
    --keep-models) KEEP_MODELS=1 ;;
    --orca) ORCA=1 ;;
    *) echo "Option inconnue : $1"; exit 2 ;;
  esac
  shift
done

if [ -t 1 ]; then C_CYAN=$'\e[36m'; C_GREEN=$'\e[32m'; C_YELLOW=$'\e[33m'; C_RED=$'\e[31m'; C_OFF=$'\e[0m'
else C_CYAN=""; C_GREEN=""; C_YELLOW=""; C_RED=""; C_OFF=""; fi
step() { printf '\n%s[%s/%s] %s%s\n' "$C_CYAN" "$1" "$STEPS" "$2" "$C_OFF"; }
ok()   { printf '  %sOK%s  %s\n' "$C_GREEN" "$C_OFF" "$1"; }
warn() { printf '  %s!%s   %s\n' "$C_YELLOW" "$C_OFF" "$1"; }
fail() {
  printf '  %sX%s   %s\n' "$C_RED" "$C_OFF" "$1"
  if [ "$UNATTENDED" = 0 ] && [ -t 0 ]; then printf '\nAppuie sur Entrée pour fermer.'; read -r _; fi
  exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }
# Version a >= b (dotted numbers).
version_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]; }
gateway_up() { curl -fsS -m 10 "$GATEWAY/capet/status" >/dev/null 2>&1; }
# Shared libraries a program needs that this system lacks (Linux), on one line.
missing_libs() {
  LD_LIBRARY_PATH="$(dirname "$1")${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ldd "$1" 2>/dev/null | awk '/not found/ {print $1}' | sort -u | tr '\n' ' '
}
# The command that installs those libraries with this distribution's package manager,
# or nothing when none of them is known. A minimal or server install (seen: a fresh
# Ubuntu 24.04) lacks what a desktop always has, and nothing here runs as root.
libs_command() {
  local lib pkgs="" tool=""
  for lib in "$@"; do
    case "$lib" in
      libnss3.so|libnssutil3.so|libsmime3.so|libnspr4.so)
        if have apt-get; then pkgs="$pkgs libnss3"; elif have zypper; then pkgs="$pkgs mozilla-nss"; else pkgs="$pkgs nss"; fi ;;
      libasound.so.2)
        if have apt-get; then
          if apt-cache show libasound2t64 >/dev/null 2>&1; then pkgs="$pkgs libasound2t64"; else pkgs="$pkgs libasound2"; fi
        elif have zypper; then pkgs="$pkgs libasound2"; else pkgs="$pkgs alsa-lib"; fi ;;
      libgomp.so.1)
        if have pacman; then pkgs="$pkgs gcc-libs"; elif have dnf; then pkgs="$pkgs libgomp"; else pkgs="$pkgs libgomp1"; fi ;;
    esac
  done
  [ -n "$pkgs" ] || return 0
  if have apt-get; then tool="sudo apt install"
  elif have dnf; then tool="sudo dnf install"
  elif have pacman; then tool="sudo pacman -S"
  elif have zypper; then tool="sudo zypper install"
  else return 0; fi
  # shellcheck disable=SC2086
  echo "$tool $(printf '%s\n' $pkgs | sort -u | tr '\n' ' ' | sed 's/ $//')"
}
# Stops with the missing libraries and how to install them. $1: what needs them.
fail_missing_libs() {
  local what="$1" cmd; shift
  cmd="$(libs_command "$@")"
  if [ -n "$cmd" ]; then
    fail "Il manque des bibliothèques système pour $what : $*. Installe-les avec « $cmd », puis relance l'installation."
  else
    fail "Il manque des bibliothèques système pour $what : $*. Installe-les avec le gestionnaire de paquets de ta distribution, puis relance l'installation."
  fi
}

OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS" in
  Darwin) MAC=1 ;;
  Linux) MAC=0 ;;
  *) echo "Système non pris en charge : $OS (Windows : CapetLocal-Setup.exe)"; exit 1 ;;
esac
# Mode --orca: what replaces Paseo (service, omp command, ia-locale command).
SERVICE="capet-local.service"
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$SERVICE"
BIN_DIR="$HOME/.local/bin"
WRAPPER_MARK="# capet-local:omp-wrapper"
[ "$ORCA" = 1 ] && [ "$MAC" = 1 ] && { echo "Le mode --orca n'existe que sous Linux pour l'instant (il s'appuie sur systemd)."; exit 1; }
find_bun() {
  local c
  for c in "${BUN_INSTALL:+$BUN_INSTALL/bin/bun}" "$HOME/.bun/bin/bun" "$(command -v bun 2>/dev/null || true)"; do
    [ -n "$c" ] && [ -x "$c" ] && { echo "$c"; return 0; }
  done
  return 1
}
install_bun() {
  local dest_bin="$1" zip tmp
  echo "  Installation de Bun (runtime de l'agent)..."
  # Bun's own script needs unzip, often missing: fetch the release and unpack it ourselves.
  if [ "$MAC" = 1 ]; then zip="bun-darwin-aarch64"
  elif grep -q avx2 /proc/cpuinfo; then zip="bun-linux-x64"
  else zip="bun-linux-x64-baseline"; fi
  tmp="$(mktemp -d)"
  curl -fL --retry 5 --progress-bar -o "$tmp/bun.zip" "https://github.com/oven-sh/bun/releases/latest/download/$zip.zip" || fail "Téléchargement de Bun impossible."
  if have unzip; then unzip -q "$tmp/bun.zip" -d "$tmp"
  elif have python3; then python3 -m zipfile -e "$tmp/bun.zip" "$tmp"
  elif have bsdtar; then bsdtar -xf "$tmp/bun.zip" -C "$tmp"
  else fail "Il faut unzip pour installer Bun (sudo apt install unzip)."; fi
  mkdir -p "$dest_bin"
  mv "$tmp/$zip/bun" "$dest_bin/bun" && chmod +x "$dest_bin/bun"
  ln -sf bun "$dest_bin/bunx"
  rm -rf "$tmp"
  [ -x "$dest_bin/bun" ] || fail "Bun ne s'est pas installé dans $dest_bin (https://bun.sh)."
}

# --- Désinstallation ---------------------------------------------------------
# Retire le plugin et l'agent « IA locale » de Paseo, puis le moteur, l'agent Oh My Pi, les
# journaux et les modèles. Paseo, Bun et Node.js restent : ils servent à d'autres choses.
if [ "$UNINSTALL" = 1 ]; then
  if [ "$MAC" = 1 ]; then DEFAULT_HOME="$HOME/Library/Application Support/CapetLocal"
  else DEFAULT_HOME="${XDG_DATA_HOME:-$HOME/.local/share}/CapetLocal"; fi
  DATA_DIR="$DEFAULT_HOME"
  [ -f "$DEFAULT_HOME/home.txt" ] && DATA_DIR="$(tr -d '\r\n' < "$DEFAULT_HOME/home.txt")"
  echo "Désinstallation de l'IA locale pour Paseo"
  echo "  Dossier des données : $DATA_DIR"
  if [ "$UNATTENDED" = 0 ] && [ -t 0 ]; then
    if [ "$KEEP_MODELS" = 0 ]; then
      printf '  Supprimer aussi les modèles téléchargés (10 à 33 Go chacun) ? [O/n] '; read -r A
      case "$A" in n|N) KEEP_MODELS=1 ;; esac
    fi
    printf "  Désinstaller l'IA locale maintenant ? [O/n] "; read -r A
    case "$A" in n|N) echo "Annulé."; exit 0 ;; esac
  fi
  curl -fsS -m 30 -X POST "$GATEWAY/capet/stop" >/dev/null 2>&1 && ok "Modèle déchargé"
  # Mode --orca: the service, then the commands this installer wrote (never someone else's omp).
  if [ -f "$UNIT" ]; then
    systemctl --user disable --now "$SERVICE" >/dev/null 2>&1
    rm -f "$UNIT"; systemctl --user daemon-reload >/dev/null 2>&1
    ok "Service $SERVICE retiré"
  fi
  if [ -f "$BIN_DIR/omp" ] && grep -qF "$WRAPPER_MARK" "$BIN_DIR/omp"; then rm -f "$BIN_DIR/omp"; ok "Commande omp de l'IA locale retirée"; fi
  rm -f "$BIN_DIR/ia-locale"
  PASEO=""
  for c in "/Applications/Paseo.app/Contents/Resources/bin/paseo" "$HOME/Applications/Paseo.app/Contents/Resources/bin/paseo" \
           "/opt/Paseo/resources/bin/paseo" "$HOME/.local/opt/Paseo/resources/bin/paseo" "$(command -v paseo 2>/dev/null)"; do
    [ -n "$c" ] && [ -x "$c" ] && { PASEO="$c"; break; }
  done
  CONFIG="$HOME/.paseo/config.json"
  if [ -n "$PASEO" ]; then "$PASEO" plugin remove "$PLUGIN_ID" >/dev/null 2>&1; ok "Plugin retiré de Paseo"; fi
  HELPER="$HERE/setup/install-helper.mjs"; [ -f "$HELPER" ] || HELPER="$HERE/install-helper.mjs"
  BUN_UNINSTALL="$(find_bun || true)"
  if [ -f "$CONFIG" ] && [ -n "$BUN_UNINSTALL" ] && [ -f "$HELPER" ]; then
    "$BUN_UNINSTALL" "$HELPER" remove-provider "$CONFIG" || warn "Configuration de Paseo non modifiée."
  fi
  rm -rf "$HOME/.paseo/plugin-settings/$PLUGIN_ID"
  [ -n "$PASEO" ] && "$PASEO" reload >/dev/null 2>&1
  # A llama-server of ours still running.
  pkill -f "^$DATA_DIR/runtime/" 2>/dev/null
  # Local agents still open: Oh My Pi processes keep the agent files open.
  pkill -f "$DATA_DIR/agent/" 2>/dev/null; sleep 1
  # Only what this installer created: --data-dir may point at a folder with other things.
  for name in runtime plugin agent omp logs; do rm -rf "${DATA_DIR:?}/$name"; done
  rm -f "$DATA_DIR/state.json" "$DATA_DIR/calibration.json" "$DATA_DIR/contexts.json" "$DATA_DIR/settings.json"
  if [ "$KEEP_MODELS" = 1 ]; then
    ok "Fichiers supprimés, modèles gardés dans $DATA_DIR/models"
  else
    rm -rf "${DATA_DIR:?}/models"
    rm -f "$DEFAULT_HOME/home.txt"
    rmdir "$DATA_DIR" "$DEFAULT_HOME" 2>/dev/null
    ok "Fichiers et modèles supprimés"
  fi
  printf '\n%sTerminé.%s Paseo, Bun et Node.js restent installés.\n' "$C_GREEN" "$C_OFF"
  exit 0
fi

have curl || fail "curl est nécessaire (sudo apt install curl, ou l'équivalent de ta distribution)."
have tar || fail "tar est nécessaire."

# --- 1. Paseo (ou Orca) -------------------------------------------------------
if [ "$ORCA" = 1 ]; then
step 1 "Orca"
ORCA_CLI="$(command -v orca 2>/dev/null)"; [ -z "$ORCA_CLI" ] && [ -x "$HOME/.orca/cli/bin/orca" ] && ORCA_CLI="$HOME/.orca/cli/bin/orca"
if [ -n "$ORCA_CLI" ]; then ok "Orca trouvé ($ORCA_CLI) : il lancera l'agent omp, sans passer par Paseo"
else warn "Orca introuvable ici : la commande omp marchera quand même dans un terminal (https://orca.dev)."; fi
have systemctl || fail "systemd est nécessaire pour le mode --orca (le plugin y tourne en service utilisateur)."
else
step 1 "Paseo"
find_paseo() {
  local c
  if [ "$MAC" = 1 ]; then
    for c in "/Applications/Paseo.app/Contents/Resources/bin/paseo" "$HOME/Applications/Paseo.app/Contents/Resources/bin/paseo"; do
      [ -x "$c" ] && { echo "$c"; return; }
    done
  else
    # .deb / .rpm install, then our own per-user copy.
    for c in "/opt/Paseo/resources/bin/paseo" "$HOME/.local/opt/Paseo/resources/bin/paseo"; do
      [ -x "$c" ] && { echo "$c"; return; }
    done
  fi
  c="$(command -v paseo 2>/dev/null)" && [ -n "$c" ] && { echo "$c"; return; }
  return 1
}
FEED="https://github.com/getpaseo/paseo/releases/latest/download"
PASEO="$(find_paseo)"
if [ -z "$PASEO" ]; then
  TMP="$(mktemp -d)"
  if [ "$MAC" = 1 ]; then
    [ "$ARCH" = "arm64" ] || fail "Ce Mac a un processeur Intel : il faut un Mac à puce Apple (M1 ou plus récent)."
    YML="$(curl -fsSL "$FEED/latest-mac.yml")" || fail "Impossible de joindre GitHub pour télécharger Paseo."
    FILE="$(printf '%s\n' "$YML" | sed -n 's/^ *- url: *\(Paseo-.*-arm64\.zip\) *$/\1/p' | head -n1)"
    [ -n "$FILE" ] || fail "Version de Paseo introuvable sur GitHub."
    echo "  Téléchargement de Paseo..."
    curl -fL --retry 10 --retry-delay 5 -C - --progress-bar -o "$TMP/$FILE" "$FEED/$FILE" || fail "Téléchargement de Paseo impossible."
    SHA="$(printf '%s\n' "$YML" | awk -v f="$FILE" '$0 ~ "url: *"f"$" {getline; sub(/^ *sha512: */, ""); print; exit}')"
    if [ -n "$SHA" ] && [ "$(shasum -a 512 -b "$TMP/$FILE" | cut -d' ' -f1 | xxd -r -p | base64)" != "$SHA" ]; then
      fail "Le fichier de Paseo téléchargé est abîmé : relance l'installation."
    fi
    DEST="/Applications"; [ -w "$DEST" ] || { DEST="$HOME/Applications"; mkdir -p "$DEST"; }
    ditto -x -k "$TMP/$FILE" "$DEST" || fail "Paseo n'a pas pu être décompressé dans $DEST."
    xattr -dr com.apple.quarantine "$DEST/Paseo.app" 2>/dev/null || true
  else
    [ "$ARCH" = "x86_64" ] || fail "Paseo pour Linux n'existe qu'en x86_64 (processeur actuel : $ARCH)."
    VERSION="$(curl -fsSL "$FEED/latest-linux.yml" | sed -n 's/^version: *//p' | head -n1)"
    [ -n "$VERSION" ] || fail "Impossible de joindre GitHub pour télécharger Paseo."
    FILE="Paseo-$VERSION-x64.tar.gz"
    echo "  Téléchargement de Paseo $VERSION (environ 140 Mo)..."
    curl -fL --retry 10 --retry-delay 5 -C - --progress-bar -o "$TMP/$FILE" "$FEED/$FILE" || fail "Téléchargement de Paseo impossible."
    mkdir -p "$HOME/.local/opt" "$HOME/.local/bin" "$HOME/.local/share/applications"
    rm -rf "$HOME/.local/opt/Paseo"
    mkdir -p "$HOME/.local/opt/Paseo"
    tar -xzf "$TMP/$FILE" -C "$HOME/.local/opt/Paseo" --strip-components=1 || fail "Paseo n'a pas pu être décompressé."
    ln -sf "$HOME/.local/opt/Paseo/resources/bin/paseo" "$HOME/.local/bin/paseo"
    # Without the setuid chrome-sandbox (needs root), Electron must run without its sandbox.
    cat > "$HOME/.local/share/applications/paseo.desktop" <<EOF
[Desktop Entry]
Name=Paseo
Exec="$HOME/.local/opt/Paseo/Paseo" --no-sandbox %U
Icon=$HOME/.local/opt/Paseo/resources/icon.png
Type=Application
Categories=Development;
EOF
  fi
  rm -rf "$TMP"
  PASEO="$(find_paseo)" || fail "Paseo ne s'est pas installé. Installe-le depuis https://paseo.sh puis relance l'installation."
fi
# Paseo is an Electron app: on a minimal Linux it is unpacked fine but cannot start for
# want of a system library. Say which one now, rather than "OK" then a five-minute wait.
PASEO_VERSION="$("$PASEO" --version 2>/dev/null | tail -n1)"
if [ -z "$PASEO_VERSION" ] && [ "$MAC" = 0 ]; then
  PASEO_BIN="$(dirname "$(readlink -f "$PASEO")")/../../Paseo.bin"
  LIBS="$(missing_libs "$PASEO_BIN")"
  # shellcheck disable=SC2086
  [ -n "$LIBS" ] && fail_missing_libs "Paseo" $LIBS
fi
[ -n "$PASEO_VERSION" ] || fail "Paseo est installé mais ne démarre pas. Lance « $PASEO --version » dans un terminal pour voir l'erreur."
ok "Paseo $PASEO_VERSION"
CONFIG="$HOME/.paseo/config.json"
if [ ! -f "$CONFIG" ]; then
  echo "  Première configuration de Paseo..."
  "$PASEO" onboard --relay --voice disable --timeout 300 >/dev/null 2>&1
  [ -f "$CONFIG" ] || fail "La première configuration de Paseo a échoué (paseo onboard)."
  ok "Service Paseo configuré et démarré (accès depuis le téléphone activé)"
else
  "$PASEO" start --timeout 180 >/dev/null 2>&1
fi
fi

# --- 2. Carte graphique -----------------------------------------------------
step 2 "Carte graphique"
VRAM_GB=0
if [ "$MAC" = 1 ]; then
  [ "$ARCH" = "arm64" ] || fail "Il faut un Mac à puce Apple (M1 ou plus récent)."
  CHIP="$(sysctl -n machdep.cpu.brand_string 2>/dev/null)"
  RAM_GB=$(( $(sysctl -n hw.memsize) / 1073741824 ))
  # macOS lets the GPU use about 2/3 of the RAM (3/4 above 36 GB).
  if [ "$RAM_GB" -gt 36 ]; then VRAM_GB=$(( RAM_GB * 3 / 4 )); else VRAM_GB=$(( RAM_GB * 2 / 3 )); fi
  ok "$CHIP, $RAM_GB Go de mémoire, dont environ $VRAM_GB Go utilisables par l'IA (moteur Metal)"
  warn "Mac : prise en charge expérimentale. Les modèles y tournent plus lentement que sur une carte NVIDIA."
  MACOS="$(sw_vers -productVersion)"
  version_ge "$MACOS" "14.0" || warn "macOS $MACOS : macOS 14 (Sonoma) ou plus récent est conseillé."
elif have nvidia-smi && nvidia-smi -L >/dev/null 2>&1; then
  # Several cards: the plugin runs the engine on the one with the most VRAM.
  BEST="$(nvidia-smi --query-gpu=memory.total,name,driver_version,compute_cap --format=csv,noheader,nounits | sort -t, -k1 -n -r | head -n1)"
  COUNT="$(nvidia-smi -L | wc -l | tr -d ' ')"
  MEM="$(echo "$BEST" | cut -d, -f1 | tr -d ' ')"
  NAME="$(echo "$BEST" | cut -d, -f2 | sed 's/^ *//')"
  DRIVER="$(echo "$BEST" | cut -d, -f3 | tr -d ' ')"
  CAP="$(echo "$BEST" | cut -d, -f4 | tr -d ' ')"
  VRAM_GB=$(( (MEM + 512) / 1024 ))
  ok "$NAME, $VRAM_GB Go de VRAM, pilote $DRIVER"
  [ "$COUNT" -gt 1 ] && ok "$COUNT cartes détectées : l'IA locale utilisera seulement la $NAME"
  # RTX 50 (Blackwell, compute 12.x): CUDA 13 engine, driver 580+. Others: CUDA 12.8, 570+.
  NEED=570; [ "${CAP%%.*}" -ge 12 ] && NEED=580
  [ "${DRIVER%%.*}" -ge "$NEED" ] || fail "Pilote NVIDIA trop ancien ($DRIVER, il faut $NEED ou plus). Mets-le à jour avec le gestionnaire de pilotes de ta distribution puis relance l'installation."
else
  # AMD (amdgpu publishes its VRAM in sysfs), engine on Vulkan.
  BEST=0
  for dev in /sys/class/drm/card[0-9]*/device; do
    [ -r "$dev/mem_info_vram_total" ] || continue
    T=$(cat "$dev/mem_info_vram_total"); [ "$T" -gt "$BEST" ] && BEST=$T
  done
  [ "$BEST" -gt 0 ] || fail "Aucune carte graphique détectée. Il faut une carte NVIDIA (avec son pilote propriétaire) ou AMD."
  VRAM_GB=$(( (BEST / 1048576 + 512) / 1024 ))
  ok "Carte AMD, $VRAM_GB Go de VRAM (moteur Vulkan)"
  warn "Cartes AMD : prise en charge expérimentale. Les cartes NVIDIA restent les plus rapides."
  # grep reads to the end (no -q): with pipefail, an early exit cuts ldconfig off (SIGPIPE) and
  # the check fails on a big library cache (seen on Arch) although Vulkan is there.
  if ! { ldconfig -p || /sbin/ldconfig -p; } 2>/dev/null | grep 'libvulkan\.so\.1' >/dev/null; then
    if have pacman; then VK="sudo pacman -S vulkan-radeon vulkan-icd-loader"
    elif have dnf; then VK="sudo dnf install mesa-vulkan-drivers vulkan-loader"
    elif have zypper; then VK="sudo zypper install libvulkan_radeon libvulkan1"
    else VK="sudo apt install mesa-vulkan-drivers libvulkan1"; fi
    fail "Vulkan est absent. Installe-le ($VK) puis relance l'installation."
  fi
  # ROCm (offered on these cards, see catalog.ts) talks to the card through /dev/kfd.
  if [ -e /dev/kfd ] && [ ! -r /dev/kfd ]; then
    warn "Le moteur ROCm d'AMD (option) demande l'accès à /dev/kfd : sudo usermod -aG render $USER, puis reconnecte-toi. Vulkan marche sans."
  fi
fi
[ "$VRAM_GB" -lt 8 ] && warn "Moins de 8 Go utilisables : aucun modèle n'est conseillé pour cette machine."

# The llama.cpp engine for Linux needs the GNU OpenMP runtime. Checked here, before the
# engine and 10 to 33 GB of model are downloaded: without it the engine exits with code 127.
if [ "$MAC" = 0 ]; then
  LDCACHE="$( { ldconfig -p || /sbin/ldconfig -p; } 2>/dev/null)"
  if [ -n "$LDCACHE" ] && ! printf '%s\n' "$LDCACHE" | grep 'libgomp\.so\.1' >/dev/null; then
    fail_missing_libs "le moteur llama.cpp" libgomp.so.1
  fi
fi

# --- 3. Mémoire et dossier des données ----------------------------------------
step 3 "Mémoire et dossier des données"
if [ "$MAC" = 1 ]; then
  ok "$RAM_GB Go de mémoire unifiée"
  DEFAULT_HOME="$HOME/Library/Application Support/CapetLocal"
else
  RAM_GB=$(( $(awk '/^MemTotal:/ {print $2}' /proc/meminfo) / 1048576 ))
  if [ "$RAM_GB" -lt 15 ]; then warn "$RAM_GB Go de RAM : 16 Go minimum conseillés, 32 Go requis sur 8 Go de VRAM (conseillés sur 10 à 12 Go)."
  elif [ "$VRAM_GB" -lt 10 ] && [ "$RAM_GB" -lt 28 ]; then warn "$RAM_GB Go de RAM avec $VRAM_GB Go de VRAM : 32 Go de RAM minimum sont requis pour le profil 8 Go."
  else ok "$RAM_GB Go de RAM"; fi
  DEFAULT_HOME="${XDG_DATA_HOME:-$HOME/.local/share}/CapetLocal"
fi
POINTER="$DEFAULT_HOME/home.txt"
if [ -z "$DATA_DIR" ] && [ -f "$POINTER" ]; then DATA_DIR="$(tr -d '\r\n' < "$POINTER")"; fi
[ -z "$DATA_DIR" ] && DATA_DIR="$DEFAULT_HOME"
mkdir -p "$DATA_DIR" "$DEFAULT_HOME" || fail "Impossible de créer le dossier $DATA_DIR."
DATA_DIR="$(cd "$DATA_DIR" && pwd)"
# The plugin reads this pointer to find its data folder (engine, models, logs).
if [ "$DATA_DIR" != "$DEFAULT_HOME" ]; then printf '%s' "$DATA_DIR" > "$POINTER"; else rm -f "$POINTER"; fi
FREE_GB=$(( $(df -Pk "$DATA_DIR" | awk 'NR==2 {print $4}') / 1048576 ))
ok "Moteur et modèles dans $DATA_DIR ($FREE_GB Go libres)"
[ "$FREE_GB" -lt 38 ] && warn "Moins de 38 Go libres sur ce disque : un modèle pèse de 11 à 33 Go (avec table Engram sur SSD)."

# --- 4. Bun + Oh My Pi ------------------------------------------------------
step 4 "Agent Oh My Pi"
DEFAULT_BUN_BIN="${BUN_INSTALL:-$HOME/.bun}/bin"
BUN="$(find_bun || true)"
if [ -z "$BUN" ]; then
  install_bun "$DEFAULT_BUN_BIN"
  BUN="$DEFAULT_BUN_BIN/bun"
fi
BUN_VERSION="$("$BUN" --version 2>/dev/null | cut -d- -f1)"
if ! version_ge "$BUN_VERSION" "$MIN_BUN"; then
  echo "  Mise à jour de Bun ${BUN_VERSION:-inconnue} -> $MIN_BUN ou plus (requis par Oh My Pi)..."
  "$BUN" upgrade >/dev/null 2>&1 || true
  BUN_VERSION="$("$BUN" --version 2>/dev/null | cut -d- -f1)"
  if ! version_ge "$BUN_VERSION" "$MIN_BUN"; then
    # Package-managed Bun (Homebrew, distro...) may not self-upgrade: install official Bun in DEFAULT_BUN_BIN.
    install_bun "$DEFAULT_BUN_BIN"
    BUN="$DEFAULT_BUN_BIN/bun"
    BUN_VERSION="$("$BUN" --version 2>/dev/null | cut -d- -f1)"
    version_ge "$BUN_VERSION" "$MIN_BUN" || fail "Bun ${BUN_VERSION:-inconnue} est trop ancien et n'a pas pu être mis à jour vers $MIN_BUN ou plus."
  fi
fi
BUN_BIN="$(dirname "$BUN")"
export PATH="$BUN_BIN:$PATH"
ok "Bun $BUN_VERSION"
# Oh My Pi in its own folder, run by bun directly (see findOmp in the plugin).
AGENT_DIR="$DATA_DIR/agent"
CLI="$AGENT_DIR/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js"
CURRENT=""; [ -f "$CLI" ] && CURRENT="$("$BUN" "$CLI" --version 2>/dev/null)"
case "$CURRENT" in
  "omp/$OMP_VERSION"*) ;;
  *)
    echo "  Installation d'Oh My Pi $OMP_VERSION..."
    rm -rf "$AGENT_DIR"; mkdir -p "$AGENT_DIR"
    echo '{ "name": "capet-local-agent", "private": true }' > "$AGENT_DIR/package.json"
    (cd "$AGENT_DIR" && "$BUN" add "@oh-my-pi/pi-coding-agent@$OMP_VERSION" >/dev/null 2>&1)
    CURRENT=""; [ -f "$CLI" ] && CURRENT="$("$BUN" "$CLI" --version 2>/dev/null)"
    case "$CURRENT" in omp/*) ;; *) fail "Oh My Pi ne démarre pas après installation : $CURRENT" ;; esac
    ;;
esac
ok "Oh My Pi ${CURRENT#omp/}"

# --- 5. Node.js -------------------------------------------------------------
step 5 "Node.js (outils navigateur de l'agent)"
if have npx; then
  ok "Node.js $(node --version)"
elif [ "$SKIP_NODE" = 1 ]; then
  warn "Ignoré : les outils navigateur (Playwright, Chrome DevTools) ne seront pas disponibles."
elif [ "$MAC" = 1 ] && have brew; then
  echo "  Installation de Node.js..."
  brew install node >/dev/null 2>&1
  if have npx; then ok "Node.js $(node --version)"; else warn "Node.js non installé : outils navigateur indisponibles (https://nodejs.org)."; fi
else
  warn "Node.js absent : installe-le pour les outils navigateur (https://nodejs.org, ou le gestionnaire de paquets de ta distribution)."
fi

# --- 6. Plugin --------------------------------------------------------------
step 6 "Plugin IA locale"
SOURCE="$HERE/$PLUGIN_ID"
[ -f "$SOURCE/paseo-plugin.json" ] || fail "Dossier du plugin introuvable : $SOURCE"
TARGET="$DATA_DIR/plugin/$PLUGIN_ID"
rm -rf "$TARGET"; mkdir -p "$TARGET"
# Paseo provides zod and its SDK to plugins: node_modules and test tools are not needed.
(cd "$SOURCE" && tar -cf - --exclude=./node_modules --exclude=./standalone/node_modules --exclude=./tools .) | (cd "$TARGET" && tar -xf -) || fail "Copie du plugin impossible."
ok "Plugin copié dans $TARGET"
HELPER="$HERE/setup/install-helper.mjs"
[ -f "$HELPER" ] || HELPER="$HERE/install-helper.mjs"
if [ "$ORCA" = 1 ]; then
  # Without Paseo the plugin runs as a user service (standalone/serve.ts), with the zod Paseo
  # would have given it. Its gateway answers on the same port: the agents see no difference.
  (cd "$TARGET/standalone" && "$BUN" install --production >/dev/null 2>&1) || fail "Dépendances du service introuvables (bun install dans $TARGET/standalone)."
  if gateway_up && ! systemctl --user is-active --quiet "$SERVICE"; then
    fail "Le port 8190 est déjà pris (le plugin tourne sans doute dans Paseo). Il ne peut servir qu'à l'un des deux : retire-le de Paseo ou arrête Paseo, puis relance."
  fi
  mkdir -p "$(dirname "$UNIT")"
  cat > "$UNIT" <<UNIT_EOF
[Unit]
Description=IA locale (capet-local) : passerelle et moteur llama.cpp pour Oh My Pi
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$TARGET/standalone
ExecStart=$BUN run serve.ts
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=30

[Install]
WantedBy=default.target
UNIT_EOF
  systemctl --user daemon-reload && systemctl --user enable "$SERVICE" >/dev/null 2>&1 && systemctl --user restart "$SERVICE" \
    || fail "Le service $SERVICE ne démarre pas (systemctl --user status $SERVICE)."
  "$BUN" "$HELPER" wait-gateway 120 || fail "Le service ne répond pas : journalctl --user -u $SERVICE"
  ok "Service $SERVICE actif (démarre avec ta session)"
  [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" = "yes" ] \
    || warn "Pour qu'il tourne aussi sans session ouverte (connexion SSH seule, Orca à distance) : loginctl enable-linger"
  mkdir -p "$BIN_DIR"
  "$BUN" "$HELPER" omp-wrapper "$BIN_DIR/omp" || fail "La commande omp n'a pas pu être écrite."
  cp "$TARGET/standalone/ia-locale" "$BIN_DIR/ia-locale" && chmod +x "$BIN_DIR/ia-locale"
  ok "Commande ia-locale : état, vitesse, libérer la VRAM (ia-locale stop)"
  case ":$PATH:" in *":$BIN_DIR:"*) ;; *) warn "$BIN_DIR n'est pas dans le PATH : ajoute-le pour qu'Orca trouve omp." ;; esac
else
"$BUN" "$HELPER" enable-plugins "$CONFIG" || fail "Configuration de Paseo illisible : $CONFIG"
LISTED="$("$PASEO" plugin ls 2>/dev/null | grep "^$PLUGIN_ID[[:space:]]")"
# Paseo runs the plugin from the folder it was installed from: after a move of the data
# folder (--data-dir), a reload would keep running the old copy.
if [ -n "$LISTED" ] && printf '%s' "$LISTED" | grep -qF "$TARGET"; then
  "$PASEO" plugin reload "$PLUGIN_ID" >/dev/null 2>&1
  ok "Plugin déjà installé : rechargé"
else
  [ -n "$LISTED" ] && "$PASEO" plugin remove "$PLUGIN_ID" >/dev/null 2>&1
  "$PASEO" plugin install "$TARGET" >/dev/null 2>&1
  ok "Plugin installé dans Paseo"
fi
# Stop and start rather than restart: a service started before Bun was installed keeps its old PATH.
"$PASEO" daemon stop >/dev/null 2>&1
# Agents saved by older versions name a model id that no longer exists (service stopped: safe to edit).
"$BUN" "$HELPER" migrate-agents "$HOME/.paseo" || true
"$PASEO" start --timeout 180 >/dev/null 2>&1
"$BUN" "$HELPER" wait-gateway 180 || fail "Le plugin ne répond pas après le redémarrage de Paseo. Relance l'installation ; si ça persiste, envoie le dossier $DATA_DIR/logs."
ok "Plugin actif"
fi

# --- 7. Moteur, modèle et agent ---------------------------------------------
step 7 "Moteur et modèle"
if [ "$NO_MODEL" = 1 ]; then
  warn "Ignoré (option --no-model) : choisis un modèle dans Paseo > IA locale."
elif [ "$ORCA" = 1 ]; then
  "$BUN" "$HELPER" model-standalone "$DATA_DIR/settings.json" || exit 1
else
  "$BUN" "$HELPER" model "$PASEO" "$CONFIG" "$HOME/.paseo/plugin-settings/$PLUGIN_ID/local.json" || exit 1
fi

printf '\n%sTerminé.%s\n' "$C_GREEN" "$C_OFF"
if [ "$ORCA" = 1 ]; then
  echo "Dans Orca, crée un agent « OMP » : il utilise l'IA locale. Dans un terminal : omp."
  echo "Réglages (mêmes clés que la page IA locale de Paseo) : $DATA_DIR/settings.json"
  echo "Libérer la VRAM : ia-locale stop. État et vitesse : ia-locale status, ia-locale speed."
  echo "Pour désinstaller : bash CapetLocal-Setup.sh --uninstall"
  exit 0
fi
echo "Ouvre Paseo, crée un agent et choisis « IA locale » comme fournisseur."
echo "Réglages (modèle, contexte, outils) : Paseo > IA locale."
echo "Pour désinstaller : relance ce fichier avec --uninstall (bash CapetLocal-Setup.sh --uninstall)."
if [ "$UNATTENDED" = 0 ]; then
  if [ "$MAC" = 1 ]; then open -a Paseo 2>/dev/null || true
  elif [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && [ -x "$HOME/.local/opt/Paseo/Paseo" ]; then
    (setsid "$HOME/.local/opt/Paseo/Paseo" --no-sandbox >/dev/null 2>&1 &)
  fi
fi
