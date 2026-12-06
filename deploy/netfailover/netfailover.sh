#!/bin/sh
# NAS network failover: LAN1 (PRIMARY) is the main port; when it has no internet the default route moves to LAN2 (BACKUP),
# and goes back when LAN1 works again. It checks the real internet (a TCP connection through each port), not only the cable,
# because a port can be "linked" and still have a dead router behind it. Everything on the NAS (all projects) follows the default route.
PRIMARY=${PRIMARY:-eth0}
BACKUP=${BACKUP:-eth1}
GW=${GW:-192.168.1.1}
TARGETS=${TARGETS:-"1.1.1.1 8.8.8.8 9.9.9.9"}
INTERVAL=${INTERVAL:-5}
FAILS=${FAILS:-3}   # checks in a row without internet on the primary before switching away
OKS=${OKS:-6}       # checks in a row with internet on the primary before switching back
log() { echo "$(date -u +%FT%TZ) $*"; }

# the table UGOS keeps for the addresses of one port (from <addr> lookup <table>): it only knows the local subnet,
# so a probe bound to that port would never leave it. A default route in it makes the probe honest.
ensure_table() {
  dev=$1
  addr=$(ip -4 -o addr show dev "$dev" 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -1)
  [ -n "$addr" ] || return 1
  ADDR=$addr
  tbl=$(ip rule show | awk -v a="$addr" '$2=="from" && $3==a {print $5; exit}')
  if [ -z "$tbl" ]; then tbl=$([ "$dev" = "$PRIMARY" ] && echo 201 || echo 202); ip rule add from "$addr" lookup "$tbl" priority 5209 2>/dev/null; fi
  ip route replace default via "$GW" dev "$dev" table "$tbl" 2>/dev/null
  return 0
}

alive() {
  dev=$1
  ensure_table "$dev" || return 1
  # a TCP connection to port 443, from this port's own address (a router may drop pings, but not real traffic)
  for t in $TARGETS; do nc -w 3 -s "$ADDR" "$t" 443 </dev/null >/dev/null 2>&1 && return 0; done
  return 1
}

current() { ip route show default | awk '{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}'; }

switch_to() {
  log "default route: $(current) -> $1 ($2)"
  ip route replace default via "$GW" dev "$1" || log "could not change the route"
}

fails=0; oks=0
step() {
  cur=$(current)
  if alive "$PRIMARY"; then p=1; else p=0; fi
  if alive "$BACKUP"; then b=1; else b=0; fi
  if [ "$cur" = "$PRIMARY" ]; then
    oks=0
    if [ $p = 1 ]; then fails=0; else
      fails=$((fails + 1))
      if [ $fails -ge $FAILS ] && [ $b = 1 ]; then switch_to "$BACKUP" "no internet on $PRIMARY"; fails=0; fi
    fi
  else
    fails=0
    if [ $p = 1 ]; then
      oks=$((oks + 1))
      # nothing works on the backup, or LAN1 has been fine for a while: go back to the main port
      if [ $oks -ge $OKS ] || [ $b = 0 ]; then switch_to "$PRIMARY" "$PRIMARY works again"; oks=0; fi
    else
      oks=0
      if [ "$cur" != "$BACKUP" ] && [ $b = 1 ]; then switch_to "$BACKUP" "no route, $PRIMARY has no internet"; fi
    fi
  fi
}

[ "${SOURCE_ONLY:-}" = 1 ] && return 0 2>/dev/null
log "netfailover: main $PRIMARY, backup $BACKUP, gateway $GW"
while true; do step; sleep "$INTERVAL"; done
