#!/usr/bin/env bash
# local-Pi Setup für Linux (Mint):
# - installiert fehlende Host-Pakete (rootless Podman etc.)
# - fragt den Arena-Key einmalig ab und speichert ihn nur lokal (0600)
# - testet die Arena-API, ohne den Key auszugeben
# - baut das Container-Image und erstellt das Pi-Session-Volume
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${LOCAL_PI_IMAGE:-local-pi:latest}"
VOLUME="${LOCAL_PI_VOLUME:-local-pi-agent}"
ENV_FILE="${LOCAL_PI_ENV_FILE:-$HOME/.config/local-pi/arena.env}"

echo "==> local-Pi Setup"

# --- Betriebssystem -------------------------------------------------------
if [ "$(uname -s)" != "Linux" ]; then
    echo "Fehler: Dieses Setup ist für Linux gedacht." >&2
    exit 1
fi

# --- Host-Pakete ----------------------------------------------------------
PACKAGES=(podman uidmap slirp4netns fuse-overlayfs git ca-certificates curl jq)
MISSING=()
for pkg in "${PACKAGES[@]}"; do
    if ! dpkg -s "$pkg" >/dev/null 2>&1; then
        MISSING+=("$pkg")
    fi
done

if [ "${#MISSING[@]}" -gt 0 ]; then
    echo "==> Installiere fehlende Pakete: ${MISSING[*]}"
    sudo apt-get update
    sudo apt-get install -y "${MISSING[@]}"
else
    echo "==> Alle Host-Pakete bereits vorhanden."
fi

if ! command -v podman >/dev/null 2>&1; then
    echo "Fehler: podman wurde nicht installiert." >&2
    exit 1
fi

# Rootless prüfen (ohne sudo arbeiten!)
ROOTLESS="$(podman info --format '{{.Host.Security.Rootless}}' 2>/dev/null || echo unknown)"
if [ "$ROOTLESS" != "true" ]; then
    echo "Warnung: Podman meldet rootless=$ROOTLESS (erwartet: true)." >&2
    echo "         Bitte NICHT mit sudo benutzen. Test: podman run --rm docker.io/library/hello-world" >&2
fi

# --- Arena-Key ------------------------------------------------------------
install -d -m 700 "$(dirname "$ENV_FILE")"

if [ -s "$ENV_FILE" ]; then
    echo "==> Arena-Key gefunden: $ENV_FILE"
    read -r -p "Keinen neuen Key eingeben und vorhandenen behalten? [J/n] " ANSWER
    case "$ANSWER" in
        [nN]*)
            : # unten neuen Key abfragen
            ;;
        *)
            SKIP_KEY=1
            ;;
    esac
fi

if [ -z "${SKIP_KEY:-}" ]; then
    # Key wird nicht als Kommandozeilenargument und nicht im Klartext geloggt.
    read -r -s -p "Arena-API-Key eingeben (Eingabe unsichtbar): " ARENA_KEY
    echo
    if [ -z "$ARENA_KEY" ]; then
        echo "Fehler: Kein Key angegeben." >&2
        exit 1
    fi
    umask 077
    printf 'ARENA_API_KEY=%s\n' "$ARENA_KEY" > "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    unset ARENA_KEY
    echo "==> Key lokal gespeichert: $ENV_FILE (Rechte 0600)"
fi

# Key nur zum Testen in die Umgebung laden (wird nie ausgegeben).
ARENA_API_KEY="$(sed -n 's/^ARENA_API_KEY=//p' "$ENV_FILE" | tail -n 1)"
if [ -z "$ARENA_API_KEY" ]; then
    echo "Fehler: ARENA_API_KEY fehlt in $ENV_FILE" >&2
    exit 1
fi
export ARENA_API_KEY

echo "==> Teste Arena-API (GET /v1/models) ..."
HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' \
    -H "Authorization: Bearer $ARENA_API_KEY" \
    https://api.arena.ai/v1/models || echo 000)"
unset ARENA_API_KEY
case "$HTTP_CODE" in
    2*)
        echo "==> Arena-API antwortet (HTTP $HTTP_CODE)."
        ;;
    *)
        echo "Warnung: Arena-API-Test meldet HTTP $HTTP_CODE." >&2
        echo "         Prüfe Key und Guthaben/Modellfreischaltung auf https://platform.arena.ai" >&2
        echo "         Das Setup wird trotzdem mit dem Image-Build fortgesetzt." >&2
        ;;
esac

# --- Image bauen + Volume -------------------------------------------------
echo "==> Baue Container-Image $IMAGE ..."
podman build -t "$IMAGE" -f "$SCRIPT_DIR/container/Containerfile" "$SCRIPT_DIR"

echo "==> Erstelle Pi-Session-Volume $VOLUME ..."
podman volume create "$VOLUME" >/dev/null || true

cat <<EOF

Fertig. Starten mit:

  $SCRIPT_DIR/run-pi.sh /pfad/zu/deinem/projekt

Beispiele:
  $SCRIPT_DIR/run-pi.sh .
  $SCRIPT_DIR/run-pi.sh . -p "Analysiere das Projekt und führe die Tests aus."
  $SCRIPT_DIR/run-pi.sh . --model arena-claude/claude-opus-5-6
  $SCRIPT_DIR/run-pi.sh . --model arena-openai/gpt-6.3-astra
EOF
