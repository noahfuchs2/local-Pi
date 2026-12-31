#!/usr/bin/env bash
# Startet die lokale Weboberfläche (nur 127.0.0.1, keine Installation nötig).
#
#   ~/dev/local-Pi/start-webui.sh
#   => Browser öffnen: http://127.0.0.1:8765
#
# Optionale Umgebungsvariablen:
#   LOCAL_PI_WEB_PORT   (Standard: 8765)
#   LOCAL_PI_DEV_ROOT   (Standard: ~/dev)
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PORT="${LOCAL_PI_WEB_PORT:-8765}"

if ! command -v python3 >/dev/null 2>&1; then
    echo "Fehler: python3 nicht gefunden. Bitte installieren: sudo apt install python3" >&2
    exit 1
fi

echo "Weboberfläche: http://127.0.0.1:$PORT"
echo "Beenden mit Ctrl+C"
exec python3 "$SCRIPT_DIR/webui/server.py"
