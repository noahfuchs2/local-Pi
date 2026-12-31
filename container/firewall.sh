#!/usr/bin/env bash
# Offenes Internet, aber kein Zugriff auf Host, Heimnetz, VPN oder Link-Local.
# Läuft im Netzwerk-Namespace des Pods. Der Agent hat dort keine Capabilities
# und kann die Regeln deshalb nicht ändern.
set -euo pipefail

RESOLV="${LPI_RESOLV_CONF:-/etc/resolv.conf}"

dns_rules() {
    local ns
    while read -r ns; do
        case "$ns" in
            *%*) ;; # Zonen-Adressen kann nft nicht als daddr verwenden
            *:*) echo "        ip6 daddr $ns meta l4proto { tcp, udp } th dport 53 accept" ;;
            *.*) echo "        ip daddr $ns meta l4proto { tcp, udp } th dport 53 accept" ;;
        esac
    done < <(awk '$1 == "nameserver" { print $2 }' "$RESOLV")
}

# Geräte im Heimnetz haben oft öffentliche IPv6-Adressen. Deshalb das ganze
# eigene /56 sperren (typische Größe des Präfixes beim Heimanschluss) sowie
# alle direkt angeschlossenen Netze.
local_nets() {
    local family="$1"
    ip -"$family" -o addr show scope global | awk '{ print $4 }' | while read -r cidr; do
        echo "$cidr"
        [ "$family" = 4 ] || echo "${cidr%/*}/56"
    done
    ip -"$family" route show scope link 2>/dev/null \
        | awk '$1 ~ /[.:]/ && $1 !~ /^(fe80|ff)/ { print $1 }'
}

join() { paste -sd, -; }

BLOCK4="$({ printf '%s\n' 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 \
    169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/3; local_nets 4; } | join)"
BLOCK6="$({ printf '%s\n' ::/127 ::ffff:0:0/96 64:ff9b:1::/48 fc00::/7 \
    fe80::/10 ff00::/8; local_nets 6; } | join)"

nft -f - <<EOF
table inet lpi {
    set block4 {
        type ipv4_addr; flags interval; auto-merge
        elements = { $BLOCK4 }
    }
    set block6 {
        type ipv6_addr; flags interval; auto-merge
        elements = { $BLOCK6 }
    }
    chain output {
        type filter hook output priority 0; policy accept;
        oifname "lo" accept
        ct state established,related accept
        icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit } accept
$(dns_rules)
        ip daddr @block4 reject with icmpx admin-prohibited
        ip6 daddr @block6 reject with icmpx admin-prohibited
    }
}
EOF
