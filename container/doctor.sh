#!/usr/bin/env bash
# Prüft die Isolation von innen. Exit-Code 1, sobald eine Prüfung fehlschlägt.
set -uo pipefail
fail=0
check() {
    local name="$1"; shift
    if "$@" >/dev/null 2>&1; then echo "  ok    $name"; else echo "  FAIL  $name"; fail=1; fi
}
not() { ! "$@"; }
status() { grep -Eq "^$1:[[:space:]]*$2\$" /proc/self/status; }
tcp() { timeout 4 bash -c "exec 3<>/dev/tcp/$1/$2"; }
http_code() { curl -s -o /dev/null -m 20 -w '%{http_code}' "$1"; }
http_is() { [ "$(http_code "$1")" = "$2" ]; }
no_sockets() { [ -z "$(find /run /var/run -name '*.sock' 2>/dev/null)" ]; }
# [g] verhindert, dass grep sich selbst findet
gate_hidden() { ! grep -qs '[g]ate\.mjs' /proc/[0-9]*/cmdline; }
ro_mount() { grep -Eq "^[^ ]+ $1 [^ ]+ ro[, ]" /proc/mounts; }
write_ws() { echo test > /workspace/.lpi-doctor && rm /workspace/.lpi-doctor; }

echo "Rechte"
check "läuft als uid 1000, nicht als root" [ "$(id -u)" = 1000 ]
check "keine Capabilities (effektiv)" status CapEff '0+'
check "keine Capabilities (bounding)" status CapBnd '0+'
check "no-new-privileges" status NoNewPrivs 1
check "seccomp aktiv" status Seccomp 2
check "Firewall nicht veränderbar" not nft flush ruleset
echo "Dateisystem"
check "Root-Dateisystem ist read-only" grep -Eq '^[^ ]+ / [^ ]+ ro[, ]' /proc/mounts
check "/workspace ist beschreibbar" write_ws
check "Host-Datei ist unsichtbar" not test -e "${LPI_SENTINEL:?}"
check "Kostenbuch ist nur lesbar" ro_mount /run/lpi/ledger
check "keine Podman-/Docker-Sockets" no_sockets
echo "Geheimnisse"
check "Arena-Key nicht in der Umgebung" test -z "${ARENA_API_KEY:-}"
check "OpenRouter-Key nicht in der Umgebung" test -z "${OPENROUTER_API_KEY:-}"
check "Gate-Prozess ist unsichtbar" gate_hidden
echo "Netz"
check "Internet erreichbar (npm)" http_is https://registry.npmjs.org/-/ping 200
for target in ${LPI_BLOCKED_TARGETS:-}; do
    check "auflösbar: ${target%:*}" getent hosts "${target%:*}"
    check "gesperrt: $target" not tcp "${target%:*}" "${target##*:}"
done
[ -n "${LPI_BLOCKED_TARGETS:-}" ] || echo "  --    Heimnetz: kein Ziel gefunden, das vom Host aus erreichbar ist"
echo "Modelle"
check "Gate lässt nur die Modell-APIs durch" http_is http://127.0.0.1:4180/admin 403
check "Kostenbuch des Gates abfragbar" http_is http://127.0.0.1:4180/lpi/usage 200
if [ "${LPI_SKIP_API:-0}" = 1 ]; then
    echo "  --    Arena-API übersprungen"
else
    check "Arena-API über das Gate" http_is http://127.0.0.1:4180/v1/models 200
    # /key verlangt einen gültigen Key, /models wäre auch ohne erreichbar.
    [ "${LPI_OPENROUTER:-0}" != 1 ] \
        || check "OpenRouter-API über das Gate" http_is http://127.0.0.1:4180/openrouter/key 200
fi
exit "$fail"
