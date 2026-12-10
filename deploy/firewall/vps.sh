#!/bin/sh
# Host firewall for the devnet's VPS: what Docker's own rules do not cover. Run as root, after
# docker and tailscaled have started (spq-firewall.service does that, and spq-firewall-refresh.timer
# re-applies it every minute), and again after any change.
#   TAILSCALE_IP=<the VPS's Tailscale IPv4> MINER_TAILSCALE_IP=<the miner host's> sh vps.sh   # install or refresh
#   sh vps.sh --remove                                                                       # take it all out
# The rules live in their own chain of the mangle table (IPv4 and IPv6), jumped to first from
# PREROUTING: they act before the chains Docker, Tailscale and UFW rewrite, and refreshing them never
# touches those. A refresh replaces the chain atomically (iptables-restore): no moment without rules.
set -eu
CHAIN=SPQ-GUARD

if [ "${1:-}" = "--remove" ]; then
  for ipt in iptables ip6tables; do
    while $ipt -t mangle -D PREROUTING -j "$CHAIN" 2>/dev/null; do :; done
    $ipt -t mangle -F "$CHAIN" 2>/dev/null || true
    $ipt -t mangle -X "$CHAIN" 2>/dev/null || true
  done
  exit 0
fi
ipv4() { echo "$2" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' || { echo "$1 must be an IPv4 address, got '$2'" >&2; exit 1; }; }
: "${TAILSCALE_IP:?set TAILSCALE_IP to the VPS's Tailscale IPv4}"
: "${MINER_TAILSCALE_IP:?set MINER_TAILSCALE_IP to the miner host's Tailscale IPv4: nothing else on the tailnet may reach this host}"
ipv4 TAILSCALE_IP "$TAILSCALE_IP"
ipv4 MINER_TAILSCALE_IP "$MINER_TAILSCALE_IP"

# Jump to the chain from PREROUTING's first rule, and from nowhere else.
jump_first() {
  [ "$($1 -t mangle -S PREROUTING | sed -n 2p)" = "-A PREROUTING -j $CHAIN" ] && return
  $1 -t mangle -I PREROUTING 1 -j "$CHAIN"
  for n in $($1 -t mangle -L PREROUTING -n --line-numbers | awk -v c="$CHAIN" '$1 > 1 && $2 == c { print $1 }' | sort -rn); do
    $1 -t mangle -D PREROUTING "$n"
  done
}

iptables-restore --noflush <<EOF
*mangle
:$CHAIN - [0:0]
# 1. No container reaches a service of the host, through any bridge's gateway (internal networks
#    included). Only connections a container opens are dropped: replies to connections the host
#    opened (published ports going through docker-proxy) still pass.
-A $CHAIN -i spq-+ -m conntrack --ctstate NEW -m addrtype --dst-type LOCAL -j DROP
#    Nor through the bridge's broadcast or a multicast address (UDP reaches host services that way);
#    the containers use neither DHCP nor mDNS.
-A $CHAIN -i spq-+ -m addrtype --dst-type BROADCAST -j DROP
-A $CHAIN -i spq-+ -m addrtype --dst-type MULTICAST -j DROP
# 2. cloudflared (spq-egress) may open connections to Cloudflare's tunnel ports only, and never to
#    a private, CGNAT (tailnet) or link-local address.
-A $CHAIN -i spq-egress -m conntrack --ctstate NEW -d 10.0.0.0/8 -j DROP
-A $CHAIN -i spq-egress -m conntrack --ctstate NEW -d 172.16.0.0/12 -j DROP
-A $CHAIN -i spq-egress -m conntrack --ctstate NEW -d 192.168.0.0/16 -j DROP
-A $CHAIN -i spq-egress -m conntrack --ctstate NEW -d 100.64.0.0/10 -j DROP
-A $CHAIN -i spq-egress -m conntrack --ctstate NEW -d 169.254.0.0/16 -j DROP
-A $CHAIN -i spq-egress -m conntrack --ctstate NEW -p tcp -m multiport --dports 7844,443 -j RETURN
-A $CHAIN -i spq-egress -m conntrack --ctstate NEW -p udp --dport 7844 -j RETURN
-A $CHAIN -i spq-egress -m conntrack --ctstate NEW -j DROP
# 3. The miner relays (spq-miner) only accept connections; they never open one.
-A $CHAIN -i spq-miner -m conntrack --ctstate NEW -j DROP
# 4. The relays' ports are for the tailnet only: Docker's DNAT matches the destination address,
#    not the interface, so drop anything aimed at them that did not come in on tailscale0.
-A $CHAIN ! -i tailscale0 -d $TAILSCALE_IP -p tcp -m multiport --dports 9000,9001 -j DROP
# 5. From the tailnet, only the miner's host, and only to the relays. This replaces Tailscale's
#    shields-up, which must be off for the miner to connect. It sits in PREROUTING because the
#    relays' ports are DNATed and forwarded: a rule in INPUT would never see them.
-A $CHAIN -i tailscale0 -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
-A $CHAIN -i tailscale0 -s $MINER_TAILSCALE_IP -d $TAILSCALE_IP -p tcp -m multiport --dports 9000,9001 -j RETURN
-A $CHAIN -i tailscale0 -p icmp -j RETURN
-A $CHAIN -i tailscale0 -j DROP
COMMIT
EOF
jump_first iptables

# 5, IPv6: the tailnet gives this host an IPv6 address too, and nothing is published on it.
ip6tables-restore --noflush <<EOF
*mangle
:$CHAIN - [0:0]
-A $CHAIN -i tailscale0 -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
-A $CHAIN -i tailscale0 -p ipv6-icmp -j RETURN
-A $CHAIN -i tailscale0 -j DROP
COMMIT
EOF
jump_first ip6tables

iptables -t mangle -S "$CHAIN"
ip6tables -t mangle -S "$CHAIN"
