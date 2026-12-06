#!/bin/sh
# SMART of every disk, as JSON for the bot: every 3 hours. Read-only (smartctl -a asks the disk, changes nothing).
umask 000
while true; do
  {
    printf '{"ts":%s,"devices":[' "$(date +%s)"
    first=1
    for d in /dev/sd? /dev/nvme[0-9]; do
      [ -e "$d" ] || continue
      j=$(smartctl -j -a "$d" 2>/dev/null | tr -d '\n')
      [ -n "$j" ] || j='{}'
      [ $first = 1 ] || printf ','
      first=0
      printf '%s' "$j"
    done
    printf ']}\n'
  } > /ctl/smart.tmp && cat /ctl/smart.tmp > /ctl/smart.json
  rm -f /ctl/smart.tmp
  sleep 10800
done
