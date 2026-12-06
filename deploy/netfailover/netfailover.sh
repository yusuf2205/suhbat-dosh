#!/bin/sh
# NAS network failover and choice of the best port.
#  - every few seconds it checks that each port really reaches the internet (a TCP connection from the port's own address);
#  - every 15 minutes (and when a port comes back) it measures the speed and the delay of each working port;
#  - if the port in use has lost the internet, the default route moves to the best working port at once;
#  - if another port is clearly faster (1.5x, twice in a row), the route moves there; LAN1 gets a small preference;
#  - every change, and every port that drops out or comes back, is sent to the Telegram bot (TG_TOKEN and TG_CHAT in telegram.env).
# Everything on the NAS (all projects) follows the default route, so nothing else has to be configured.
PRIMARY=${PRIMARY:-eth0}          # LAN1
BACKUP=${BACKUP:-eth1}            # LAN2
GW=${GW:-192.168.1.1}
TARGETS=${TARGETS:-"1.1.1.1 8.8.8.8 9.9.9.9"}
INTERVAL=${INTERVAL:-5}
FAILS=${FAILS:-3}                 # checks in a row without internet before a port counts as down
OKS=${OKS:-6}                     # checks in a row with internet before a returned port counts as stable
SPEED_EVERY=${SPEED_EVERY:-900}   # seconds between measurements
SPEED_BYTES=${SPEED_BYTES:-10000000}
SPEED_SECS=${SPEED_SECS:-8}
SPEED_HOST=${SPEED_HOST:-speed.cloudflare.com}
GAIN=${GAIN:-150}                 # percent: another port must be this much better to take over
PRIMARY_BONUS=${PRIMARY_BONUS:-120}  # percent: LAN1 counts as this much better than it measured
PORTS="$PRIMARY $BACKUP"
STATE=${STATE:-/tmp/nf}
CTL=${CTL:-/ctl}          # shared with the bot (netbot): it writes mode, settings.env and measure_now here; this script writes status.json and events.log
NOTIFY=${NOTIFY:-on}
umask 000
mkdir -p "$STATE" "$CTL"

log() { echo "$(date -u +%FT%TZ) $*"; }
now() { awk '{printf "%d", $1*100}' /proc/uptime; }      # hundredths of a second
vn() { echo "$1" | tr -c 'A-Za-z0-9\n' _; }
get() { eval "echo \${$1:-0}"; }
lbl() { if [ "$1" = "$PRIMARY" ]; then echo LAN1; else echo LAN2; fi; }

# a message to the Telegram bot; sent in the background and retried, because right after a switch the new route needs a few seconds
notify() {
  [ "$NOTIFY" = off ] && return 0
  [ -n "${TG_TOKEN:-}" ] && [ -n "${TG_CHAT:-}" ] || return 0
  (
    n=0
    while [ $n -lt 12 ]; do
      wget -q -O /dev/null -T 10 --header 'Content-Type: application/json' \
        --post-data "{\"chat_id\":\"$TG_CHAT\",\"text\":\"$1\"}" "https://api.telegram.org/bot$TG_TOKEN/sendMessage" 2>/dev/null && exit 0
      n=$((n + 1)); sleep 10
    done
  ) &
}

# the table UGOS keeps for the addresses of one port only knows the local subnet; a default route in it lets a check
# bound to that port's address really leave through that port.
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

# does the port reach the internet: a TCP connection to port 443 from this port's own address (a router may drop pings, not real traffic)
alive() {
  ensure_table "$1" || return 1
  for t in $TARGETS; do nc -w 3 -s "$ADDR" "$t" 443 </dev/null >/dev/null 2>&1 && return 0; done
  return 1
}

# delay (ms) and speed (Mbit/s) of one working port. A failed download keeps the last numbers.
measure() {
  d=$1; v=$(vn "$d")
  ensure_table "$d" || return 0
  best=9999
  for i in 1 2 3; do
    s=$(now)
    if nc -w 3 -s "$ADDR" 1.1.1.1 443 </dev/null >/dev/null 2>&1; then c=$((($(now) - s) * 10)); [ $c -lt $best ] && best=$c; fi
  done
  [ $best -lt 9999 ] && eval "rtt_$v=$best"
  ips=$(nslookup "$SPEED_HOST" 2>/dev/null | awk '/^Address/ && $2 ~ /^[0-9.]+$/ {print $2}')
  [ -n "$ips" ] && echo "$ips" > "$STATE/speed.ips" || ips=$(cat "$STATE/speed.ips" 2>/dev/null)
  # the test goes over IPv4 only (wget would try IPv6 first, which the router may not carry): one address, written to /etc/hosts of this container
  ip4=$(echo "$ips" | head -1)
  [ -n "$ip4" ] && { grep -v " $SPEED_HOST\$" /etc/hosts > "$STATE/hosts" 2>/dev/null; echo "$ip4 $SPEED_HOST" >> "$STATE/hosts"; cat "$STATE/hosts" > /etc/hosts 2>/dev/null; }
  nets=$(echo "$ip4" | cut -d. -f1-3)
  for n in $nets; do ip route replace "$n.0/24" via "$GW" dev "$d" 2>/dev/null; done   # for the test only: this server through this port
  s=$(now)
  bytes=$(timeout "$SPEED_SECS" wget -q -O - -T 6 "https://$SPEED_HOST/__down?bytes=$SPEED_BYTES" 2>/dev/null | wc -c)
  e=$(now)
  for n in $nets; do ip route del "$n.0/24" via "$GW" dev "$d" 2>/dev/null; done
  cs=$((e - s)); [ $cs -lt 5 ] && cs=5
  if [ "$bytes" -ge 500000 ]; then eval "mbps_$v=$((bytes * 8 / cs / 10000))"; else log "speed of $d: no answer, the last value is kept"; fi
  log "$d ($(lbl "$d")): $(get mbps_$v) Mbit/s, $(get rtt_$v) ms"
  measured_at=$(date +%s)
}

# the number that ranks a port: speed, lowered by delay; before the first measurement the speed of the link itself, halved
score() {
  v=$(vn "$1"); m=$(get mbps_$v); r=$(get rtt_$v)
  if [ "$m" -le 0 ]; then m=$(($(cat /sys/class/net/"$1"/speed 2>/dev/null || echo 100) / 2)); fi
  [ "$r" -le 0 ] && r=50
  s=$((m * 1000 / (100 + r)))
  [ "$1" = "$PRIMARY" ] && s=$((s * PRIMARY_BONUS / 100))
  echo $s
}

summary() {
  out=""
  for d in $PORTS; do
    v=$(vn "$d")
    if [ "$(get down_$v)" = 1 ]; then x="нет интернета"; else x="$(get mbps_$v) Мбит/с, $(get rtt_$v) мс"; fi
    out="$out$(lbl "$d"): $x. "
  done
  echo "$out"
}

current() { ip route show default | awk '{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}'; }

switch_to() {   # <port> <reason in English> <reason in Russian>
  from=$(current)
  log "default route: $from -> $1 ($2)"
  if ip route replace default via "$GW" dev "$1"; then
    echo "$(date +%s)|$(lbl "$from")|$(lbl "$1")|$3" >> "$CTL/events.log"
    tail -n 30 "$CTL/events.log" > "$CTL/events.tmp" && cat "$CTL/events.tmp" > "$CTL/events.log"; rm -f "$CTL/events.tmp"
    notify "🔀 NAS: сеть переключена $(lbl "$from") → $(lbl "$1"): $3. $(summary)"
  else log "could not change the route"; fi
}

# settings and commands from the bot; only known names with plain values are accepted
load_settings() {
  if [ -f "$CTL/settings.env" ]; then
    eval "$(grep -E '^(SPEED_EVERY|GAIN|PRIMARY_BONUS|NOTIFY|FAILS|OKS)=[0-9a-z]+$' "$CTL/settings.env")"
  fi
  MODE=auto
  if [ -f "$CTL/mode" ]; then m=$(head -c 10 "$CTL/mode" | tr -cd 'a-z0-9'); case "$m" in auto|"$PRIMARY"|"$BACKUP") MODE=$m;; esac; fi
}

measured_at=0
write_status() {
  {
    printf '{"ts":%s,"current":"%s","mode":"%s","measured_at":%s,"ports":[' "$(date +%s)" "$(current)" "$MODE" "$measured_at"
    first=1
    for d in $PORTS; do
      v=$(vn "$d")
      [ $first = 1 ] || printf ','
      first=0
      up=true; [ "$(get down_$v)" = 1 ] && up=false
      printf '{"dev":"%s","label":"%s","up":%s,"mbps":%s,"rtt":%s,"link":%s}' "$d" "$(lbl "$d")" "$up" "$(get mbps_$v)" "$(get rtt_$v)" "$(cat /sys/class/net/$d/speed 2>/dev/null || echo 0)"
    done
    printf '],"settings":{"SPEED_EVERY":%s,"GAIN":%s,"PRIMARY_BONUS":%s,"NOTIFY":"%s"}}
' "$SPEED_EVERY" "$GAIN" "$PRIMARY_BONUS" "$NOTIFY"
  } > "$CTL/status.tmp" && cat "$CTL/status.tmp" > "$CTL/status.json"; rm -f "$CTL/status.tmp"
}

better=0; nextm=0; alldown=0
for d in $PORTS; do v=$(vn "$d"); eval "ok_$v=$OKS; fail_$v=0; down_$v=0"; done

step_inner() {
  load_settings
  cur=$(current)
  need=0; anyup=0
  if [ -f "$CTL/measure_now" ]; then rm -f "$CTL/measure_now"; nextm=0; need=1; fi
  for d in $PORTS; do
    v=$(vn "$d")
    if alive "$d"; then
      anyup=1
      eval "fail_$v=0"; o=$(($(get ok_$v) + 1)); [ $o -gt 100000 ] && o=100000; eval "ok_$v=$o"
      if [ "$(get down_$v)" = 1 ] && [ $o -ge "$OKS" ]; then
        eval "down_$v=0"; need=1
        log "$d ($(lbl "$d")) has internet again"
        [ "$d" != "$cur" ] && notify "✅ NAS: $(lbl "$d") снова с интернетом"
      fi
    else
      eval "ok_$v=0"; f=$(($(get fail_$v) + 1)); eval "fail_$v=$f"
      if [ $f -ge "$FAILS" ] && [ "$(get down_$v)" = 0 ]; then
        eval "down_$v=1"
        log "$d ($(lbl "$d")) has no internet"
        [ "$d" != "$cur" ] && notify "⚠️ NAS: на порту $(lbl "$d") пропал интернет. Проверьте кабель или порт роутера"
      fi
    fi
  done
  if [ $anyup = 0 ]; then
    alld=1; for d in $PORTS; do [ "$(get down_$(vn "$d"))" = 1 ] || alld=0; done
    if [ $alld = 1 ] && [ $alldown = 0 ]; then alldown=1; notify "🚨 NAS: интернета нет ни на LAN1, ни на LAN2"; fi
    return 0
  fi
  alldown=0

  # pinned by hand: stay on that port; if it loses the internet while the other one works, go back to automatic
  if [ "$MODE" != auto ]; then
    pv=$(vn "$MODE"); PINNED=$MODE
    if [ "$(get down_$pv)" = 0 ]; then
      [ "$cur" != "$MODE" ] && switch_to "$MODE" "chosen by hand" "выбран вручную"
      if [ "$need" = 1 ]; then for d in $PORTS; do [ "$(get fail_$(vn "$d"))" = 0 ] && measure "$d"; done; fi
      return 0
    fi
    echo auto > "$CTL/mode"; MODE=auto
    notify "⚠️ NAS: выбранный вручную порт $(lbl "$PINNED") потерял интернет, возвращён автоматический режим"
  fi

  # the port in use is down (or there is no route): the best port that works right now
  curv=$(vn "$cur")
  cur_bad=0
  if [ "$cur" != "$PRIMARY" ] && [ "$cur" != "$BACKUP" ]; then cur_bad=1
  elif [ "$(get down_$curv)" = 1 ]; then cur_bad=1; fi
  if [ $cur_bad = 1 ]; then
    pick=""; ps=-1
    for d in $PORTS; do
      v=$(vn "$d")
      [ "$(get fail_$v)" = 0 ] || continue
      [ "$(get mbps_$v)" = 0 ] && measure "$d"
      s=$(score "$d"); if [ "$s" -gt "$ps" ]; then ps=$s; pick=$d; fi
    done
    if [ -n "$pick" ] && [ "$pick" != "$cur" ]; then
      if [ "$cur" = "$PRIMARY" ] || [ "$cur" = "$BACKUP" ]; then switch_to "$pick" "no internet on $cur" "на $(lbl "$cur") пропал интернет"
      else switch_to "$pick" "no route" "не было маршрута в интернет"; fi
    fi
    better=0
    return 0
  fi

  # the port in use works: now and then look for a clearly better one
  t=$(date +%s)
  if [ $need = 1 ] || [ "$t" -ge "$nextm" ]; then
    for d in $PORTS; do v=$(vn "$d"); [ "$(get fail_$v)" = 0 ] && measure "$d"; done
    nextm=$((t + SPEED_EVERY))
    for d in $PORTS; do v=$(vn "$d"); [ "$(get fail_$v)" = 0 ] && [ "$(get mbps_$v)" -le 0 ] && nextm=$((t + 120)); done
    best=""; bs=-1
    for d in $PORTS; do
      v=$(vn "$d")
      [ "$(get down_$v)" = 0 ] && [ "$(get ok_$v)" -ge "$OKS" ] || continue
      [ "$(get mbps_$v)" -gt 0 ] || continue   # a port that has not been measured is never chosen as "faster"
      s=$(score "$d"); if [ "$s" -gt "$bs" ]; then bs=$s; best=$d; fi
    done
    cs=$(score "$cur")
    if [ "$(get mbps_$curv)" -le 0 ]; then
      best=""; nextm=$((t + 120)); log "no measurement of $cur yet, nothing is changed; measuring again soon"   # nothing to compare with
    fi
    if [ -n "$best" ] && [ "$best" != "$cur" ] && [ $((bs * 100)) -ge $((cs * GAIN)) ]; then
      better=$((better + 1))
      if [ $better -ge 2 ]; then
        switch_to "$best" "$best is faster" "$(lbl "$best") быстрее"
        better=0
      else
        nextm=$((t + 120))   # confirm soon
        log "$best looks faster than $cur, checking again"
      fi
    else
      better=0
    fi
  fi
}

step() { step_inner; write_status; }

[ "${SOURCE_ONLY:-}" = 1 ] && return 0 2>/dev/null
# the first look: a port without internet is known as down from the start (no message about it)
for d in $PORTS; do v=$(vn "$d"); if ! alive "$d"; then eval "down_$v=1; ok_$v=0; fail_$v=$FAILS"; fi; done
log "netfailover: LAN1 $PRIMARY, LAN2 $BACKUP, gateway $GW, telegram: $([ -n "${TG_TOKEN:-}" ] && echo on || echo off)"
while true; do step; sleep "$INTERVAL"; done
