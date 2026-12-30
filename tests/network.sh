#!/usr/bin/env bash
# All networking, including the gateways' firewall rules, lives below unshare.
# No physical interfaces, name service, external STUN or production credentials.
set -euo pipefail
# npm run setup:network can stage a private, checksum-verified Go module
# cache. Otherwise use the developer's existing cache. Never fetch on a run.
if [[ ${1:-} == --prepare || -d $PWD/node_modules/.lab/gomod ]]; then
  export GOMODCACHE="$PWD/node_modules/.lab/gomod"
fi
export GOCACHE="${GOCACHE:-$PWD/node_modules/.lab/go-build}"
export GOTOOLCHAIN=local
export TERM2_TEST_HOP_MS="${TERM2_TEST_HOP_MS:-7}"
export TERM2_TEST_TURN_OPEN="${TERM2_TEST_TURN_OPEN:-}"
if [[ ! $TERM2_TEST_HOP_MS =~ ^[1-9][0-9]?$ ]]; then
  echo 'TERM2_TEST_HOP_MS must be an integer from 1 through 99' >&2
  exit 2
fi
case "$TERM2_TEST_TURN_OPEN" in
  ""|host|browser) ;;
  *) echo 'TERM2_TEST_TURN_OPEN must be host, browser or unset' >&2; exit 2 ;;
esac
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
if [[ ${1:-} != --prepare ]]; then export GOPROXY=off; fi
(cd tests/turn-lab && CGO_ENABLED=0 go build -mod=readonly -modcacherw -buildvcs=false -o "$work/turn" .)
if [[ ${1:-} == --prepare ]]; then
  go -C tests/turn-lab mod verify
  exit
fi
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=network.test \
  -addext subjectAltName=IP:203.0.113.10 -keyout "$work/key" -out "$work/cert" 2>/dev/null
export TERM2_TEST_LAB="$work"
deadline=225
if [[ ${TERM2_TEST_SOAK:-} == turn ]]; then deadline=915; fi
if (( TERM2_TEST_HOP_MS > 30 )); then deadline=$((deadline + 120)); fi
export TERM2_TEST_AGENT_NAT=0
if [[ ${1:-} == --agent ]]; then
  [[ -z $TERM2_TEST_TURN_OPEN ]] || { echo 'The agent lab requires both TURN paths blocked' >&2; exit 2; }
  export TERM2_TEST_AGENT_NAT=1
  deadline=275
  if [[ ${TERM2_TEST_AGENT_MINUTES:-} == 30 ]]; then deadline=2075; fi
  if [[ ${TERM2_TEST_SOAK:-} == 1 ]]; then deadline=$((deadline + 300)); fi
fi
timeout "$deadline" unshare -Urnpf --mount-proc --kill-child bash --norc -euo pipefail -c '
  # This shell is PID 1 and owns the otherwise empty WAN network stack.
  [[ $$ == 1 && -z $(ip -4 route show) ]]
  ip link set lo up
  ip addr add 203.0.113.10/32 dev lo
  sysctl -q -w net.ipv4.ip_forward=1
  exec 9<> <(:)
  for name in h b hr br; do
    exec 7< <(exec unshare -n bash -c "echo ready; read -r done <&9")
    printf -v "$name" "%d" "$!"
    read -r <&7
  done
  configure_link() {
    local peer=$1 gateway=$2 device=$3 public=$4 private=$5 index=$6
    local gw=(nsenter -t "$gateway" -n)
    local endpoint=(nsenter -t "$peer" -n)
    ip link add "$device" index "$index" type veth peer name wan netns "$gateway"
    ip addr add "$public.1/30" dev "$device"
    ip link set "$device" up
    "${gw[@]}" ip link set lo up
    "${gw[@]}" ip addr add "$public.2/30" dev wan
    "${gw[@]}" ip link set wan up
    "${gw[@]}" ip route add default via "$public.1"
    "${gw[@]}" ip link add lan index 30 type veth peer name eth0 netns "$peer"
    "${gw[@]}" ip addr add "$private.1/24" dev lan
    "${gw[@]}" ip link set lan up
    "${endpoint[@]}" ip link set lo up
    # This fixture models IPv4 NAT. Late activation of a tentative IPv6
    # link-local address can interrupt the first Chromium TLS navigation.
    "${endpoint[@]}" ip link set dev eth0 addrgenmode none
    "${endpoint[@]}" ip addr add "$private.2/24" dev eth0
    "${endpoint[@]}" ip link set eth0 up
    "${endpoint[@]}" ip route add default via "$private.1"
    "${gw[@]}" sysctl -q -w net.ipv4.ip_forward=1
    "${gw[@]}" iptables -P FORWARD DROP
    # A home router silently drops unsolicited UDP to its WAN address. A local
    # ICMP port-unreachable here would create a competing conntrack entry.
    "${gw[@]}" iptables -A INPUT -i wan -p udp -j DROP
    "${gw[@]}" iptables -A FORWARD -i lan -o wan -j ACCEPT
    "${gw[@]}" iptables -A FORWARD -i wan -o lan -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
    "${gw[@]}" iptables -t nat -N MAPPING
    "${gw[@]}" iptables -t nat -A POSTROUTING -s "$private.0/24" -o wan -j MAPPING
    # Four delayed hops on a peer round trip, two for a coordinator round trip.
    tc qdisc add dev "$device" root netem delay "${TERM2_TEST_HOP_MS}ms"
    "${gw[@]}" tc qdisc add dev wan root netem delay "${TERM2_TEST_HOP_MS}ms"
  }
  configure_link "$h" "$hr" hostwan 192.0.2 10.11.0 10
  configure_link "$b" "$br" browserwan 198.51.100 10.22.0 11
  mapping() {
    local rule=(nsenter -t "$1" -n iptables -t nat)
    "${rule[@]}" -F MAPPING
    # Different public ports for discovery and a peer destination. Both
    # routers still allow the packets out and filter unsolicited inbound UDP.
    if [[ $3 == symmetric ]]; then
      "${rule[@]}" -A MAPPING -p udp -d 203.0.113.10 -j SNAT --to-source "$2:39000-39999"
      "${rule[@]}" -A MAPPING -p udp -j SNAT --to-source "$2:41000-41999"
    fi
    "${rule[@]}" -A MAPPING -j MASQUERADE
  }
  iptables -P FORWARD DROP
  iptables -P INPUT DROP
  iptables -A INPUT -i lo -j ACCEPT
  iptables -A INPUT -p tcp -d 203.0.113.10 --dport 443 -m comment --comment httpsIn -j ACCEPT
  iptables -N TURN
  iptables -A INPUT -d 203.0.113.10 -j TURN
  iptables -A OUTPUT -o lo -j ACCEPT
  iptables -A OUTPUT -p tcp --sport 443 -m comment --comment httpsOut -j ACCEPT
  iptables -A OUTPUT -p udp --sport 3478 -m comment --comment udpOut -j ACCEPT
  iptables -A OUTPUT -p tcp --sport 3478 -m comment --comment tcpOut -j ACCEPT
  policy() {
    mapping "$hr" 192.0.2.2 "$1"
    mapping "$br" 198.51.100.2 "$1"
    iptables -F FORWARD
    iptables -F TURN
    case "$1" in
      direct|symmetric)
        iptables -A FORWARD -p udp -m comment --comment peer -j ACCEPT ;;
      tcp|https) iptables -A FORWARD -p udp -m comment --comment blocked -j DROP ;;
      *) exit 2 ;;
    esac
    # Leave one client unrestricted at TURN while its peer loses access.
    # This does not open the direct path between the two routers.
    if [[ -n $TERM2_TEST_TURN_OPEN && ( $1 == tcp || $1 == https ) ]]; then
      iptables -A TURN -i "${TERM2_TEST_TURN_OPEN}wan" -p udp --dport 3478 -m comment --comment openUdp -j ACCEPT
      iptables -A TURN -i "${TERM2_TEST_TURN_OPEN}wan" -p tcp --dport 3478 -m comment --comment openTcp -j ACCEPT
    fi
    case "$1" in
      direct|symmetric) iptables -A TURN -p udp --dport 3478 -m comment --comment udpIn -j ACCEPT ;;
      tcp) iptables -A TURN -p tcp --dport 3478 -m comment --comment tcpIn -j ACCEPT ;;
    esac
    iptables -A TURN -m comment --comment filtered -j DROP
    iptables -Z
  }
  policy direct
  mkdir "$TERM2_TEST_LAB/io"
  cd "$TERM2_TEST_LAB/io"
  mkfifo request result
  (
    while read -r mode < request; do
      if [[ $mode == counters ]]; then
        iptables -L -nvx -Z > result
      else
        policy "$mode"
        echo ok > result
      fi
    done
  ) &
  cd - >/dev/null
  flow=tests/network.flow.mts
  if [[ $TERM2_TEST_AGENT_NAT == 1 ]]; then flow=tests/agent.flow.mts; fi
  TERM2_TEST_BROWSER_NETNS=$b nsenter -t "$h" -n node --import ../term2/node_modules/tsx/dist/loader.mjs --test "$flow"
  for router in "$hr" "$br"; do
    nsenter -t "$router" -n iptables -t nat -nvxL MAPPING | grep -Eq "^[[:space:]]*[1-9][0-9]* .*MASQUERADE"
  done
'
