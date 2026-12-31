#!/usr/bin/env bash
# Testet container/firewall.sh mit echtem nftables in unprivilegierten
# Namespaces: Ein zweiter Namespace spielt Router, Heimnetz und Internet.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
if [ "${1:-}" != inner ]; then exec unshare -Urn "$0" inner; fi

T="$(mktemp -d)"
unshare -n sleep 60 & peer=$!
trap 'kill $peer $(jobs -p) 2>/dev/null; rm -rf "$T"' EXIT
sleep 0.3
in_peer() { nsenter -t "$peer" -n "$@"; }

ip link add eth0 type veth peer name eth1 netns "$peer"
ip link set lo up; ip link set eth0 up
in_peer ip link set lo up; in_peer ip link set eth1 up
ip addr add 192.168.178.50/24 dev eth0
ip -6 addr add 2001:db8:aa:1::50/64 dev eth0 nodad
in_peer ip addr add 192.168.178.1/24 dev eth1
in_peer ip -6 addr add 2001:db8:aa:1::1/64 dev eth1 nodad
for a in 10.1.2.3 172.20.0.1 100.100.1.1 169.254.1.2 8.8.8.8 1.1.1.1; do in_peer ip addr add "$a/32" dev lo; done
for a in 2001:db8:aa:2::9 fd00::1 2606:4700::1; do in_peer ip -6 addr add "$a/128" dev lo nodad; done
ip route add default via 192.168.178.1
ip -6 route add default via 2001:db8:aa:1::1
in_peer node -e 'for (const p of [53, 80]) require("net").createServer(s => s.end()).listen(p, "::")' &
node -e 'require("net").createServer(s => s.end()).listen(3000, "0.0.0.0")' &
sleep 0.7

fails=0
tcp() { timeout 2 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; }
open()   { if tcp "$1" "$2"; then echo "ok   offen     $1 $2"; else echo "FAIL zu        $1 $2"; fails=1; fi; }
closed() { if tcp "$1" "$2"; then echo "FAIL offen     $1 $2"; fails=1; else echo "ok   gesperrt  $1 $2"; fi; }

LAN="192.168.178.1 10.1.2.3 172.20.0.1 100.100.1.1 169.254.1.2 2001:db8:aa:1::1 2001:db8:aa:2::9 fd00::1"
echo "Kontrolle ohne Firewall: alles muss erreichbar sein"
for a in $LAN 8.8.8.8 2606:4700::1; do open "$a" 80; done

printf 'nameserver 192.168.178.1\nnameserver fe80::1%%eth0\nnameserver 2001:db8:aa:1::1\n' > "$T/resolv"
LPI_RESOLV_CONF="$T/resolv" "$REPO/container/firewall.sh"
echo "Mit Firewall"
for a in $LAN; do closed "$a" 80; done
for a in 8.8.8.8 1.1.1.1 2606:4700::1; do open "$a" 80; done
open 192.168.178.1 53
open 2001:db8:aa:1::1 53
closed 10.1.2.3 53
open 127.0.0.1 3000
open 192.168.178.50 3000
[ "$fails" = 0 ] && echo "Firewall-Tests bestanden."
exit "$fails"
