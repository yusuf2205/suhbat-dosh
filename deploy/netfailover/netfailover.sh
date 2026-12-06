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
QUIET=${QUIET:-off}            # quiet hours: only the important notices (the site or all the internet is down) come at once, the rest comes as one message in the morning
QUIET_FROM=${QUIET_FROM:-23}
QUIET_TO=${QUIET_TO:-7}   # Tashkent time (UTC+5)
SITE_HOST=${SITE_HOST:-suhbat-dosh.uz}          # the site is looked at from outside every SITE_EVERY steps ("" = do not)
SITE_EVERY=${SITE_EVERY:-6}
SITE_FAILS=${SITE_FAILS:-3}
TUNNELS=${TUNNELS:-suhbat-cloudflared-1}         # restarted (once in 10 minutes) when the site is unreachable but the internet works
DIS_DEV=""; DIS_UNTIL=0; DIS_SEEN=""
LAN_EVERY=${LAN_EVERY:-120}        # steps between looks at the home network (10 minutes); "" or 0 = never
umask 000
mkdir -p "$STATE" "$CTL"

log() { echo "$(date -u +%FT%TZ) $*"; }
now() { awk '{printf "%d", $1*100}' /proc/uptime; }      # hundredths of a second
vn() { echo "$1" | tr -c 'A-Za-z0-9\n' _; }
get() { eval "echo \${$1:-0}"; }
lbl() { if [ "$1" = "$PRIMARY" ]; then echo LAN1; else echo LAN2; fi; }

quiet_now() {
  [ -f "$CTL/snooze" ] && [ "$(cat "$CTL/snooze" 2>/dev/null | tr -cd '0-9')" -gt "$(date +%s)" ] 2>/dev/null && return 0
  [ "${VACATION:-off}" = on ] && return 0
  [ "$QUIET" = on ] || return 1
  h=$(date -u +%H | awk '{print ($1 + 5) % 24}')
  if [ "$QUIET_FROM" -gt "$QUIET_TO" ]; then [ "$h" -ge "$QUIET_FROM" ] || [ "$h" -lt "$QUIET_TO" ]
  else [ "$h" -ge "$QUIET_FROM" ] && [ "$h" -lt "$QUIET_TO" ]; fi
}

# a message to the Telegram bot; sent in the background and retried, because right after a switch the new route needs a few seconds
notify() {   # <text> [crit]: in quiet hours only "crit" is sent at once, the rest waits in a file and goes out in the morning
  [ "$NOTIFY" = off ] && return 0
  # the site journal of the administrators reads this file too (it is there even when Telegram is not reachable)
  echo "$(date +%s)000|$([ "${2:-}" = crit ] && echo crit || echo info)|$(printf '%s' "$1" | tr '
|' '/!' | cut -c1-400)" >> "$CTL/notices.log"
  [ -n "${TG_TOKEN:-}" ] || return 0
  if [ "${2:-}" != crit ] && quiet_now; then
    echo "$(date -u +%H:%M | awk -F: '{printf "%02d:%s", ($1 + 5) % 24, $2}') $1" >> "$CTL/quiet.watchman"
    return 0
  fi
  # TG_CHAT may list several ids (comma separated); the bot adds more of them to $CTL/chats
  text="$1"
  chats="$(echo "${TG_CHAT:-}" | tr ',' ' ') $(cat "$CTL/chats" 2>/dev/null | tr -cd '0-9\n-' | tr '\n' ' ')"
  for c in $chats; do
    (
      n=0
      while [ $n -lt 12 ]; do
        wget -q -O /dev/null -T 10 --header 'Content-Type: application/json'           --post-data "{\"chat_id\":\"$c\",\"text\":\"$text\"}" "https://api.telegram.org/bot$TG_TOKEN/sendMessage" 2>/dev/null && exit 0
        n=$((n + 1)); sleep 10
      done
    ) &
  done
}

# a name resolved over IPv4 only: written to /etc/hosts of this container (wget would try IPv6 first, which the router may not carry)
pin_host() {   # <host> -> prints the IPv4 address, or nothing when DNS does not answer
  ip4=$(nslookup "$1" 2>/dev/null | awk '/^Address/ && $2 ~ /^[0-9.]+$/ {print $2; exit}')
  [ -n "$ip4" ] || return 1
  grep -v " $1\$" /etc/hosts > "$STATE/hosts" 2>/dev/null; echo "$ip4 $1" >> "$STATE/hosts"; cat "$STATE/hosts" > /etc/hosts 2>/dev/null
  echo "$ip4"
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

# does the router answer (it drops pings but answers TCP on its own address): tells "the router is gone" from "the provider is gone"
router_state=ok; router_fails=0
router_check() {
  if nc -w 2 "$GW" 80 </dev/null >/dev/null 2>&1 || nc -w 2 "$GW" 53 </dev/null >/dev/null 2>&1; then
    router_fails=0
    if [ "$router_state" = down ]; then router_state=ok; notify "✅ NAS: роутер снова отвечает"; fi
  else
    router_fails=$((router_fails + 1))
    if [ $router_fails -ge 3 ] && [ "$router_state" = ok ]; then router_state=down; notify "📡 NAS: роутер ($GW) не отвечает. Проверьте его питание и кабель до NAS" crit; fi
  fi
}

# does the port reach the internet: a TCP connection to port 443 from this port's own address (a router may drop pings, not real traffic)
alive() {
  [ "$1" = "$DIS_DEV" ] && return 1   # switched off for the test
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
  ip4=$(pin_host "$SPEED_HOST") || ip4=$(cat "$STATE/speed.ip" 2>/dev/null)
  [ -n "$ip4" ] && echo "$ip4" > "$STATE/speed.ip"
  nets=$(echo "$ip4" | cut -d. -f1-3)
  for n in $nets; do ip route replace "$n.0/24" via "$GW" dev "$d" 2>/dev/null; done   # for the test only: this server through this port
  s=$(now)
  bytes=$(timeout "$SPEED_SECS" wget -q -O - -T 6 "https://$SPEED_HOST/__down?bytes=$SPEED_BYTES" 2>/dev/null | wc -c)
  e=$(now)
  for n in $nets; do ip route del "$n.0/24" via "$GW" dev "$d" 2>/dev/null; done
  cs=$((e - s)); [ $cs -lt 5 ] && cs=5
  if [ "$bytes" -ge 500000 ]; then
    mb=$((bytes * 8 / cs / 10000)); eval "mbps_$v=$mb"
    check_slow "$d" "$mb"
    echo "$(date +%s)|$d|$mb|$(get rtt_$v)" >> "$CTL/history.log"
    [ "$(wc -l < "$CTL/history.log")" -gt 3000 ] && { tail -n 2500 "$CTL/history.log" > "$STATE/h.tmp"; cat "$STATE/h.tmp" > "$CTL/history.log"; }
  else log "speed of $d: no answer, the last value is kept"; fi
  log "$d ($(lbl "$d")): $(get mbps_$v) Mbit/s, $(get rtt_$v) ms"
  measured_at=$(date +%s)
}

# a port that has become much slower than its own usual speed (the middle of its last 12 measurements) is reported, though it still "works"
check_slow() {
  d=$1; now_mb=$2; v=$(vn "$d")
  hist=$(grep "|$d|" "$CTL/history.log" 2>/dev/null | tail -n 12 | cut -d'|' -f3 | sort -n)
  cnt=$(echo "$hist" | grep -c .)
  [ "$cnt" -ge 6 ] || return 0
  med=$(echo "$hist" | awk '{a[NR]=$1} END{print a[int((NR+1)/2)]}')
  [ "$med" -ge 5 ] || return 0
  if [ "$(get slow_$v)" = 0 ] && [ $((now_mb * 3)) -lt "$med" ]; then
    eval "slow_$v=1"; notify "📉 NAS: порт $(lbl "$d") замедлился: сейчас $now_mb Мбит/с, обычно около $med"
  elif [ "$(get slow_$v)" = 1 ] && [ $((now_mb * 2)) -ge "$med" ]; then
    eval "slow_$v=0"; notify "📈 NAS: скорость порта $(lbl "$d") восстановилась: $now_mb Мбит/с"
  fi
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
    eval "$(grep -E '^(SPEED_EVERY|GAIN|PRIMARY_BONUS|NOTIFY|FAILS|OKS|QUIET|QUIET_FROM|QUIET_TO|VACATION)=[0-9a-z]+$' "$CTL/settings.env")"
  fi
  # a test: one port is treated as having no internet for a few minutes ("<dev> <until, epoch seconds>")
  DIS_DEV=""; DIS_UNTIL=0
  if [ -f "$CTL/disable" ]; then
    set -- $(head -c 60 "$CTL/disable" | tr -cd 'a-z0-9 
')
    if [ "${2:-0}" -gt "$(date +%s)" ] 2>/dev/null && { [ "$1" = "$PRIMARY" ] || [ "$1" = "$BACKUP" ]; }; then DIS_DEV=$1; DIS_UNTIL=$2; else rm -f "$CTL/disable"; fi
  fi
  MODE=auto
  if [ -f "$CTL/mode" ]; then m=$(head -c 10 "$CTL/mode" | tr -cd 'a-z0-9'); case "$m" in auto|"$PRIMARY"|"$BACKUP") MODE=$m;; esac; fi
}

measured_at=0
write_status() {
  {
    printf '{"ts":%s,"current":"%s","mode":"%s","measured_at":%s,"site":"%s","tunnel_at":%s,"disabled":{"dev":"%s","until":%s},"router":"%s","ports":[' "$(date +%s)" "$(current)" "$MODE" "$measured_at" "$site_state" "$tunnel_at" "$DIS_DEV" "${DIS_UNTIL:-0}" "$router_state"
    first=1
    for d in $PORTS; do
      v=$(vn "$d")
      [ $first = 1 ] || printf ','
      first=0
      up=true; [ "$(get down_$v)" = 1 ] && up=false
      printf '{"dev":"%s","label":"%s","up":%s,"mbps":%s,"rtt":%s,"link":%s}' "$d" "$(lbl "$d")" "$up" "$(get mbps_$v)" "$(get rtt_$v)" "$(cat /sys/class/net/$d/speed 2>/dev/null || echo 0)"
    done
    printf '],"settings":{"SPEED_EVERY":%s,"GAIN":%s,"PRIMARY_BONUS":%s,"NOTIFY":"%s","QUIET":"%s","QUIET_FROM":%s,"QUIET_TO":%s}}
' "$SPEED_EVERY" "$GAIN" "$PRIMARY_BONUS" "$NOTIFY" "$QUIET" "$QUIET_FROM" "$QUIET_TO"
  } > "$CTL/status.tmp" && cat "$CTL/status.tmp" > "$CTL/status.json"; rm -f "$CTL/status.tmp"
}

site_fails=0; site_state=ok; site_since=0; tunnel_at=0; tick=0
site_check() {
  [ -n "$SITE_HOST" ] || return 0
  if ! ip4=$(pin_host "$SITE_HOST"); then dns=нет; else dns=ок; fi
  if [ "$dns" = ок ] && wget -q -O /dev/null -T 8 "https://$SITE_HOST/healthz" 2>/dev/null; then
    site_fails=0
    if [ "$site_state" = down ]; then
      site_state=ok; notify "✅ Сайт $SITE_HOST снова доступен снаружи (не работал $((($(date +%s) - site_since) / 60 + 1)) мин)" crit
    fi
    return 0
  fi
  site_fails=$((site_fails + 1))
  [ "$site_fails" -ge "$SITE_FAILS" ] || return 0
  if [ "$site_state" = ok ]; then
    site_state=down; site_since=$(date +%s)
    notify "🚨 Сайт $SITE_HOST недоступен снаружи (DNS: $dns). Интернет на NAS есть, порт: $(lbl "$(current)")" crit
  fi
  # the tunnel often needs a restart after the route has changed
  t=$(date +%s)
  if [ -n "$TUNNELS" ] && [ $((t - tunnel_at)) -ge 600 ] && command -v docker >/dev/null 2>&1; then
    tunnel_at=$t
    for c in $TUNNELS; do docker restart "$c" >/dev/null 2>&1 && log "restarted $c" && notify "🔧 NAS: перезапустил туннель $c"; done
  fi
}

# who is in the home network: every device that answers is learned the first time (silently), a device never seen before is reported
lan_scan() {
  base=$(ip -4 -o addr show dev "$PRIMARY" 2>/dev/null | awk '{print $4}' | head -1 | cut -d. -f1-3)
  [ -n "$base" ] || return 0
  pids=""; i=1
  while [ $i -le 254 ]; do ping -c 1 -W 1 "$base.$i" >/dev/null 2>&1 & pids="$pids $!"; i=$((i + 1)); done
  wait $pids 2>/dev/null
  own=$(cat /sys/class/net/"$PRIMARY"/address /sys/class/net/"$BACKUP"/address 2>/dev/null | tr 'A-Z' 'a-z')
  now_s=$(date +%s)
  first=0; [ -f "$CTL/lan.known" ] || { first=1; : > "$CTL/lan.known"; }
  ip neigh show 2>/dev/null | awk -v b="$base." 'index($1, b) == 1 && /lladdr/ {print tolower($5), $1}' | sort -u -k1,1 > "$STATE/lan.now"
  newcount=0
  while read -r mac addr; do
    echo "$own" | grep -q "$mac" && continue
    if ! grep -q "^$mac|" "$CTL/lan.known"; then
      echo "$mac|$addr|$([ $first = 1 ] && echo 0 || echo $now_s)" >> "$CTL/lan.known"
      newcount=$((newcount + 1))
      [ $first = 0 ] && notify "📡 NAS: новое устройство в домашней сети: $addr, MAC $mac. Если это не ваше — смените пароль Wi-Fi"
    fi
  done < "$STATE/lan.now"
  [ $first = 1 ] && notify "📡 NAS: запомнил устройства домашней сети ($newcount). О новых буду сообщать"
  {
    printf '{"ts":%s,"known":%s,"devices":[' "$now_s" "$(wc -l < "$CTL/lan.known")"
    f=1
    while read -r mac addr; do
      echo "$own" | grep -q "$mac" && continue
      seen=$(grep "^$mac|" "$CTL/lan.known" | head -1 | cut -d'|' -f3)
      isnew=false; [ "${seen:-0}" -gt 0 ] && [ $((now_s - seen)) -lt 86400 ] && isnew=true
      [ $f = 1 ] || printf ','
      f=0; printf '{"ip":"%s","mac":"%s","new":%s}' "$addr" "$mac" "$isnew"
    done < "$STATE/lan.now"
    printf ']}
'
  } > "$CTL/lan.tmp" && cat "$CTL/lan.tmp" > "$CTL/lan.json"; rm -f "$CTL/lan.tmp"
}

better=0; nextm=0; alldown=0
for d in $PORTS; do v=$(vn "$d"); eval "ok_$v=$OKS; fail_$v=0; down_$v=0"; done

step_inner() {
  load_settings
  # the test of a port: told when it starts and ends; refused when the other port has no internet either
  if [ -n "$DIS_DEV" ]; then
    if [ "$DIS_SEEN" != "$DIS_DEV" ]; then
      other=$([ "$DIS_DEV" = "$PRIMARY" ] && echo "$BACKUP" || echo "$PRIMARY")
      if alive "$other"; then DIS_SEEN=$DIS_DEV; notify "🧪 NAS: тест. Порт $(lbl "$DIS_DEV") отключён от сети до $(date -u -d @$DIS_UNTIL +%H:%M 2>/dev/null | awk -F: '{printf "%02d:%s", ($1 + 5) % 24, $2}') (ташкентское время). Сеть должна уйти на $(lbl "$other")"
      else rm -f "$CTL/disable"; DIS_DEV=""; notify "🧪 NAS: тест отменён: на порту $(lbl "$other") тоже нет интернета, отключать нечего" crit; fi
    fi
  elif [ -n "$DIS_SEEN" ]; then
    notify "🧪 NAS: тест закончен, порт $(lbl "$DIS_SEEN") снова в работе"; DIS_SEEN=""
  fi
  # what waited for the end of the quiet hours
  if ! quiet_now && [ -s "$CTL/quiet.watchman" ]; then
    notify "🌙 Пока был тихий режим:
$(awk '{printf "%s%s", (NR>1?"\n":""), $0}' "$CTL/quiet.watchman")" crit
    : > "$CTL/quiet.watchman"
  fi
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
    if [ $alld = 1 ] && [ $alldown = 0 ]; then
      alldown=1; router_check
      if nc -w 2 "$GW" 80 </dev/null >/dev/null 2>&1 || nc -w 2 "$GW" 53 </dev/null >/dev/null 2>&1; then rt="Роутер отвечает, значит нет связи у провайдера (или кабель от роутера)."; else rt="Роутер тоже не отвечает: проверьте его питание и кабели до NAS."; fi
      notify "🚨 NAS: интернета нет ни на LAN1, ни на LAN2. $rt" crit
    fi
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
        # a port that flaps: after 4 changes in half an hour the choice by speed is frozen for 30 minutes (a dead port is still left at once)
        recent=$(awk -F'|' -v t=$((t - 1800)) '$1>=t' "$CTL/events.log" 2>/dev/null | wc -l)
        if [ "$t" -lt "${hold_until:-0}" ]; then
          log "switching by speed is on hold"
        elif [ "$recent" -ge 4 ]; then
          hold_until=$((t + 1800))
          notify "⏸ NAS: порт переключался $recent раз за полчаса, выбор по скорости заморожен на 30 минут (оставляю $(lbl "$cur")). Проверьте кабели и роутер"
        else
          switch_to "$best" "$best is faster" "$(lbl "$best") быстрее"
        fi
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

step() {
  step_inner
  tick=$((tick + 1))
  if [ $anyup = 1 ] && [ $((tick % SITE_EVERY)) -eq 0 ]; then site_check; fi
  if [ $((tick % 6)) -eq 1 ]; then router_check; fi
  if [ -n "$LAN_EVERY" ] && [ "$LAN_EVERY" -gt 0 ] && [ $((tick % LAN_EVERY)) -eq 3 ]; then lan_scan; fi
  write_status
}

[ "${SOURCE_ONLY:-}" = 1 ] && return 0 2>/dev/null
# the first look: a port without internet is known as down from the start (no message about it)
for d in $PORTS; do v=$(vn "$d"); if ! alive "$d"; then eval "down_$v=1; ok_$v=0; fail_$v=$FAILS"; fi; done
log "netfailover: LAN1 $PRIMARY, LAN2 $BACKUP, gateway $GW, telegram: $([ -n "${TG_TOKEN:-}" ] && echo on || echo off)"
while true; do step; sleep "$INTERVAL"; done
