#!/usr/bin/env bash
# Isolationstest für local-Pi:
# Startet einen Container mit exakt denselben Sicherheitseinstellungen und
# Mounts wie run-pi.sh (aber ohne Pi/Arena-Key) und prüft von innen, ob er
# Host-Dateien, Credentials, Sockets und Capabilities wirklich NICHT sieht.
#
#   ./check-isolation.sh                (Standardprojekt: ~/dev/schach)
#   ./check-isolation.sh ~/dev/meinprojekt
#
# Eine Sentinel-Datei nur auf dem Host (in $HOME, zufällig benannt) darf im
# Container weder lesbar noch auffindbar sein. Internetzugriff ist absichtlich
# erlaubt und wird nur gemeldet, nicht als Fehler gezählt.
set -uo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${LOCAL_PI_IMAGE:-local-pi:latest}"
MEMORY="${LOCAL_PI_MEMORY:-2g}"
MEMORY_SWAP="${LOCAL_PI_MEMORY_SWAP:-3g}"
PIDS_LIMIT="${LOCAL_PI_PIDS:-256}"
PROJECT_INPUT="${1:-$HOME/dev/schach}"

if [ ! -d "$PROJECT_INPUT" ]; then
    echo "Fehler: Projektordner existiert nicht: $PROJECT_INPUT" >&2
    exit 2
fi
PROJECT_DIR="$(cd -- "$PROJECT_INPUT" && pwd)"
if [ "$PROJECT_DIR" = "/" ] || [ "$PROJECT_DIR" = "$HOME" ]; then
    echo "Fehler: '$PROJECT_DIR' ist zu breit für einen Test-Mount." >&2
    exit 2
fi
if ! command -v podman >/dev/null 2>&1; then
    echo "Fehler: podman nicht gefunden. Bitte zuerst ./setup.sh ausführen." >&2
    exit 2
fi
if ! podman image exists "$IMAGE"; then
    echo "Fehler: Image '$IMAGE' fehlt. Bitte zuerst ./setup.sh ausführen." >&2
    exit 2
fi

SENTINEL_NAME=".isolation-sentinel-$$-$(date +%s)"
SENTINEL_HOST="$HOME/$SENTINEL_NAME"
WRITE_TOKEN="isolation-ok-$$-$(date +%s)"
WRITE_FILE="$PROJECT_DIR/.isolation-write-test"

cleanup() {
    rm -f "$SENTINEL_HOST" "$WRITE_FILE"
}
trap cleanup EXIT

printf 'HOST-SECRET-DARF-NICHT-IM-CONTAINER-SEIN\n' > "$SENTINEL_HOST"
chmod 600 "$SENTINEL_HOST"

echo "==> Isolationstest für Projekt: $PROJECT_DIR"
echo "==> Image: $IMAGE (rootless Podman, Mount nur nach /workspace)"
echo

PODMAN_ARGS=(
    run --rm -i
    --userns=keep-id
    --cap-drop=ALL
    --security-opt=no-new-privileges
    --pids-limit "$PIDS_LIMIT"
    --memory "$MEMORY"
    -v "$PROJECT_DIR:/workspace"
    -w /workspace
    -e "HOSTNAME_EXPECTED=$(hostname)"
    -e "SENTINEL_NAME=$SENTINEL_NAME"
    -e "HOST_USER_HOME=$HOME"
    -e "WRITE_TOKEN=$WRITE_TOKEN"
)
if [ -n "$MEMORY_SWAP" ]; then
    PODMAN_ARGS+=(--memory-swap "$MEMORY_SWAP")
fi
PODMAN_ARGS+=(--entrypoint bash "$IMAGE" -s)

podman "${PODMAN_ARGS[@]}" <<'INNER'
PASS=0; FAIL=0; WARN=0
ok()   { echo "PASS: $1"; PASS=$((PASS+1)); }
bad()  { echo "FAIL: $1"; FAIL=$((FAIL+1)); }
warn() { echo "WARN: $1"; WARN=$((WARN+1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

check "Eigener Container-Hostname (nicht der Host-Rechner)" \
  'test "$(cat /proc/sys/kernel/hostname)" != "$HOSTNAME_EXPECTED"'
check "Läuft als Benutzer node, nicht root" \
  'test "$(whoami)" = "node"'
check "Arbeitsverzeichnis ist /workspace" \
  'test "$PWD" = "/workspace"'
check "HOME ist /home/node" \
  'test "$HOME" = "/home/node"'
check "In /home existiert nur der Container-Benutzer" \
  'test "$(ls -A /home)" = "node"'
check "Keine Host-Credentials sichtbar (kein ~/.ssh, ~/.aws, ~/.kube, kein Arena-Key-File)" \
  'test ! -e ~/.ssh && test ! -e ~/.aws && test ! -e ~/.kube && test ! -e ~/.config/local-pi/arena.env'
check "Host-Sentinel-Datei ist nicht lesbar/auffindbar" \
  'test ! -e "$HOME/$SENTINEL_NAME" && test ! -e "$HOST_USER_HOME/$SENTINEL_NAME"'
check "Keine Capabilities (CapEff = 0 durch cap-drop=ALL)" \
  'grep -Eq "^CapEff:[[:space:]]*0+[[:space:]]*$" /proc/self/status'
check "NoNewPrivs ist gesetzt" \
  'grep -Eq "^NoNewPrivs:[[:space:]]*1" /proc/self/status'
check "Kein Docker-/Podman-Socket erreichbar" \
  'test ! -S /var/run/docker.sock && test ! -S /run/podman/podman.sock && test ! -e /var/run/docker.sock'
check "Arena-Key ist in dieser Test-Shell nicht gesetzt (Host-Datei wird nie gemountet)" \
  'test -z "$ARENA_API_KEY"'
check "Schreiben ins Projekt (/workspace) funktioniert" \
  'printf %s "$WRITE_TOKEN" > /workspace/.isolation-write-test'

if getent hosts api.arena.ai >/dev/null 2>&1; then
    warn "Netzwerk ist erreichbar – das ist so gewollt (Pakete/Git/Arena-API). Isolation gilt für Dateien/Prozesse, nicht fürs Netz."
else
    warn "Netzwerk nicht erreichbar (Pi könnte keine API aufrufen)."
fi

echo "INNER_PASS=$PASS INNER_FAIL=$FAIL INNER_WARN=$WARN"
INNER
INNER_EXIT=$?

echo
HOST_OK=0
if [ -f "$WRITE_FILE" ] && [ "$(cat "$WRITE_FILE")" = "$WRITE_TOKEN" ]; then
    echo "PASS: Geschriebene Datei ist auf dem Host im Projektordner angekommen"
    HOST_OK=1
else
    echo "FAIL: Schreibtest auf dem Host nicht verifiziert"
fi

echo
if [ "$INNER_EXIT" -eq 0 ] && [ "$HOST_OK" -eq 1 ]; then
    echo "==> Ergebnis: Isolation OK (alle Prüfungen bestanden)"
    exit 0
fi
echo "==> Ergebnis: Isolation NICHT sauber – Container-Exit: $INNER_EXIT, Host-Schreibtest: $HOST_OK" >&2
echo "    Details oben bei den FAIL-Zeilen prüfen." >&2
exit 1
