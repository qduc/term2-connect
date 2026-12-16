#!/usr/bin/env bash
# Always start with new user, net, PID and mount namespaces. No host networking changes.
set -euo pipefail
exec timeout 45 unshare -Urnpf --mount-proc --kill-child bash --norc -euo pipefail -c '
  # PID 1 is the router. Two independent namespaces hold the clients until PID 1 exits.
  # A private pipe keeps each namespace holder blocked until the bounded lab exits.
  exec 9<> <(:)
  exec 7< <(exec unshare -n bash -c "echo ready; read -r done <&9")
  h=$!
  read -r <&7
  exec 8< <(exec unshare -n bash -c "echo ready; read -r done <&9")
  b=$!
  read -r <&8
  for link in wan lan; do
    if [[ $link == wan ]]; then ns=$h; prefix=172.24.0; idx=10; else ns=$b; prefix=10.23.0; idx=11; fi
    # Distinct ifindices avoid a spurious NO-CARRIER on the first veth pair on some kernels.
    ip link add "$link" index "$idx" type veth peer name eth0 netns "$ns"
    ip addr add "$prefix.1/24" dev "$link"
    ip link set dev "$link" up
    nsenter -t "$ns" -n ip link set lo up
    nsenter -t "$ns" -n ip addr add "$prefix.2/24" dev eth0
    nsenter -t "$ns" -n ip link set dev eth0 up
  done
  nsenter -t "$b" -n ip route add default via 10.23.0.1
  # The host deliberately has NO route to the browser LAN.
  nsenter -t "$h" -n ip route add unreachable 10.23.0.0/24
  nsenter -t "$h" -n ip route add default via 172.24.0.1
  sysctl -q -w net.ipv4.ip_forward=1
  iptables -t nat -A POSTROUTING -s 10.23.0.0/24 -o wan -p udp -j MASQUERADE
  trap "iptables -t nat -L POSTROUTING -vnx" EXIT
  if [[ ${TERM2_TEST_CONTROL_NAT:-} == 1 ]]; then
    # Both endpoints initiate TCP to the independent edge on router loopback.
    # There is no TCP pipe from the browser to the host. WebRTC crosses real NAT.
    ip link set lo up
    for ns in "$b" "$h"; do
      nsenter -t "$ns" -n socat TCP4-LISTEN:8790,bind=127.0.0.1,reuseaddr,fork "EXEC:nsenter -t 1 -n socat STDIO TCP4\:127.0.0.1\:8790" &
    done
    TERM2_TEST_BROWSER_NETNS=$b nsenter -t "$h" -n node --import ../term2/node_modules/tsx/dist/loader.mjs --test tests/term2.flow.mts
  else
    nsenter -t "$h" -n socat TCP4-LISTEN:8787,bind=127.0.0.1,reuseaddr "EXEC:nsenter -t $b -n socat STDIO TCP4\:127.0.0.1\:8787" &
    PROBE_HOST_NETNS=$h nsenter -t "$b" -n node --test --test-name-pattern="real browser" tests/connect.test.ts
  fi
  iptables -t nat -L POSTROUTING -vnx | grep -Eq "^[[:space:]]*[1-9][0-9]* .*MASQUERADE"
'
