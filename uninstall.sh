#!/usr/bin/env bash
# Entfernt Image und Pi-Session-Volume.
# Die Arena-Key-Datei wird nur mit --purge-key gelöscht.
#
#   ./uninstall.sh              Image + Volume entfernen
#   ./uninstall.sh --purge-key  zusätzlich Key-Datei löschen
set -euo pipefail

IMAGE="${LOCAL_PI_IMAGE:-local-pi:latest}"
VOLUME="${LOCAL_PI_VOLUME:-local-pi-agent}"
ENV_FILE="${LOCAL_PI_ENV_FILE:-$HOME/.config/local-pi/arena.env}"

read -r -p "Image '$IMAGE' und Volume '$VOLUME' löschen? [y/N] " ANSWER
case "$ANSWER" in
    [yY]*)
        podman image rm -f "$IMAGE" 2>/dev/null || true
        podman volume rm -f "$VOLUME" 2>/dev/null || true
        echo "Entfernt: $IMAGE, $VOLUME"
        ;;
    *)
        echo "Abgebrochen."
        exit 0
        ;;
esac

if [ "${1:-}" = "--purge-key" ]; then
    read -r -p "Auch Arena-Key-Datei $ENV_FILE löschen? [y/N] " ANSWER
    case "$ANSWER" in
        [yY]*)
            rm -f "$ENV_FILE"
            echo "Gelöscht: $ENV_FILE"
            ;;
    esac
fi
