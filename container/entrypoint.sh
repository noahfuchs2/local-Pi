#!/usr/bin/env bash
# Kopiert die (geheimnislose) Modellkonfiguration ins Pi-Agentenverzeichnis
# und startet Pi. Der Arena-Key kommt nur per Umgebungsvariable herein.
set -euo pipefail

AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
mkdir -p "$AGENT_DIR"

if [ -f /opt/local-pi/models.json ]; then
    cp /opt/local-pi/models.json "$AGENT_DIR/models.json"
fi

exec pi "$@"
