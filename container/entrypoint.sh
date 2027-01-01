#!/usr/bin/env bash
# Einstieg im Agenten-Container: entrypoint.sh pi|run|bash|doctor [Argumente]
set -euo pipefail

LPI_DIR="${LPI_DIR:-/opt/lpi}"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
mkdir -p "$AGENT_DIR"

# Von lpi verwaltet, bei jedem Start aktualisiert:
cp "$LPI_DIR/config/models.json" "$LPI_DIR/config/AGENTS.md" "$AGENT_DIR/"
mkdir -p "$AGENT_DIR/extensions"
cp "$LPI_DIR/config/extensions/lpi-cache.ts" "$AGENT_DIR/extensions/"
# Liegt ein OpenRouter-Key beim Gate, läuft Pi darüber. Eine Kopie aus /login wird
# entfernt, damit der Key nicht im Home des Agenten liegen bleibt.
if [ "${LPI_OPENROUTER:-0}" = 1 ]; then
    jq '.providers.openrouter += {baseUrl: "http://127.0.0.1:4180/openrouter", apiKey: "lpi-gate-placeholder"}' \
        "$LPI_DIR/config/models.json" > "$AGENT_DIR/models.json"
    auth="$AGENT_DIR/auth.json"
    if jq -e '.openrouter' "$auth" >/dev/null 2>&1; then
        (umask 077; jq 'del(.openrouter)' "$auth" > "$auth.new")
        mv "$auth.new" "$auth"
        echo "lpi: OpenRouter-Login aus dem Agenten entfernt, den Key setzt jetzt das Gate ein." >&2
    fi
fi
# Gehört danach dem Nutzer, nur beim ersten Start angelegt:
[ -e "$AGENT_DIR/settings.json" ] || cp "$LPI_DIR/config/settings.json" "$AGENT_DIR/"

# /tmp ist ein kleines tmpfs und kostet RAM. Größere Temp-Dateien auf die Platte.
export TMPDIR="$HOME/.cache/tmp"
mkdir -p "$TMPDIR"
find "$TMPDIR" -mindepth 1 -mtime +1 -delete 2>/dev/null || true

mode="${1:-pi}"
[ "$#" -eq 0 ] || shift
case "$mode" in
    pi)     exec pi "$@" ;;
    run)    pi --mode json -p "$@" | node "$LPI_DIR/render.mjs" ;;
    bash)   exec bash "$@" ;;
    doctor) exec "$LPI_DIR/doctor.sh" "$@" ;;
    *)      echo "Unbekannter Modus: $mode" >&2; exit 2 ;;
esac
