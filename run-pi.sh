#!/usr/bin/env bash
# Startet Pi im rootless Podman-Container.
# Gemountet wird nur das angegebene Projektverzeichnis (nach /workspace)
# plus ein separates Volume für Pi-Sessions. Keine Host-Credentials.
#
# Verwendung:
#   ./run-pi.sh /pfad/zu/deinem/projekt [Pi-Argumente...]
#   ./run-pi.sh . -p "Aufgabe beschreiben"
#   ./run-pi.sh . --model arena-claude/claude-opus-5-6
#   ./run-pi.sh . --model arena-openai/gpt-6.3-astra
#
# Optionale Umgebungsvariablen:
#   LOCAL_PI_MEMORY      (Standard: 2g)
#   LOCAL_PI_MEMORY_SWAP (Standard: 3g, leer = kein Swap-Limit)
#   LOCAL_PI_PIDS        (Standard: 256)
#   LOCAL_PI_TIMEOUT     (Sekunden, Standard: 0 = kein Timeout)
#   LOCAL_PI_IMAGE       (Standard: local-pi:latest)
#   LOCAL_PI_VOLUME      (Standard: local-pi-agent)
#   LOCAL_PI_ENV_FILE    (Standard: ~/.config/local-pi/arena.env)
set -euo pipefail

IMAGE="${LOCAL_PI_IMAGE:-local-pi:latest}"
VOLUME="${LOCAL_PI_VOLUME:-local-pi-agent}"
ENV_FILE="${LOCAL_PI_ENV_FILE:-$HOME/.config/local-pi/arena.env}"
MEMORY="${LOCAL_PI_MEMORY:-2g}"
MEMORY_SWAP="${LOCAL_PI_MEMORY_SWAP:-3g}"
PIDS_LIMIT="${LOCAL_PI_PIDS:-256}"
TIMEOUT_SECS="${LOCAL_PI_TIMEOUT:-0}"

# --- Projektverzeichnis -----------------------------------------------------
if [ "$#" -lt 1 ]; then
    echo "Verwendung: $0 /pfad/zu/deinem/projekt [Pi-Argumente...]" >&2
    exit 2
fi

PROJECT_INPUT="$1"
shift

if [ ! -d "$PROJECT_INPUT" ]; then
    echo "Fehler: Projektverzeichnis existiert nicht: $PROJECT_INPUT" >&2
    exit 1
fi

PROJECT_DIR="$(cd -- "$PROJECT_INPUT" && pwd)"

# Sicherheitsbremse: niemals das komplette Home- oder Wurzelverzeichnis mounten.
if [ "$PROJECT_DIR" = "/" ] || [ "$PROJECT_DIR" = "$HOME" ]; then
    echo "Fehler: '$PROJECT_DIR' ist zu breit. Bitte ein konkretes Projektverzeichnis angeben." >&2
    exit 1
fi

# --- Voraussetzungen --------------------------------------------------------
if ! command -v podman >/dev/null 2>&1; then
    echo "Fehler: podman nicht gefunden. Bitte zuerst ./setup.sh ausführen." >&2
    exit 1
fi

if ! podman image exists "$IMAGE"; then
    echo "Fehler: Container-Image '$IMAGE' fehlt. Bitte zuerst ./setup.sh ausführen." >&2
    exit 1
fi

if [ ! -f "$ENV_FILE" ]; then
    echo "Fehler: Arena-Key-Datei fehlt: $ENV_FILE" >&2
    echo "Bitte zuerst ./setup.sh ausführen." >&2
    exit 1
fi

# Key einlesen, ohne ihn auszugeben oder als Argument zu übergeben.
ARENA_API_KEY="$(sed -n 's/^ARENA_API_KEY=//p' "$ENV_FILE" | tail -n 1 | tr -d '\r')"
if [ -z "$ARENA_API_KEY" ]; then
    echo "Fehler: ARENA_API_KEY fehlt in $ENV_FILE" >&2
    exit 1
fi
export ARENA_API_KEY

podman volume create "$VOLUME" >/dev/null 2>&1 || true

# --- Container starten ------------------------------------------------------
PODMAN_ARGS=(
    run
    --rm
    --userns=keep-id
    --cap-drop=ALL
    --security-opt=no-new-privileges
    --pids-limit "$PIDS_LIMIT"
    --memory "$MEMORY"
    -v "$PROJECT_DIR:/workspace"
    -v "$VOLUME:/home/node/.pi/agent"
    -w /workspace
    -e ARENA_API_KEY
)

if [ -n "$MEMORY_SWAP" ]; then
    PODMAN_ARGS+=(--memory-swap "$MEMORY_SWAP")
fi

# TTY nur im interaktiven Modus zuweisen (sonst schlägt -p-Automatikbetrieb fehl).
if [ -t 0 ] && [ -t 1 ]; then
    PODMAN_ARGS+=(--interactive --tty)
fi

PODMAN_ARGS+=("$IMAGE")

if [ "$TIMEOUT_SECS" != "0" ]; then
    exec timeout --foreground "$TIMEOUT_SECS" podman "${PODMAN_ARGS[@]}" "$@"
else
    exec podman "${PODMAN_ARGS[@]}" "$@"
fi
