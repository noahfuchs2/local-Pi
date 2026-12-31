#!/usr/bin/env bash
# Start des Gate-Containers: erst Firewall, dann alle Rechte abgeben,
# dann das Key-Gateway. Schlägt die Firewall fehl, startet nichts.
set -euo pipefail
/opt/lpi/firewall.sh
exec setpriv --reuid=65534 --regid=65534 --clear-groups \
    --inh-caps=-all --no-new-privs \
    node /opt/lpi/gate.mjs
