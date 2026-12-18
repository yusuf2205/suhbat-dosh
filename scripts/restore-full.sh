#!/bin/sh
# A full restore test, on the NAS, next to the live site (which it does not touch):
#   1. the newest snapshot (backups/db-*.db) is copied to a scratch folder,
#   2. a SEPARATE container of the same image is started on that copy: no network at all, nothing in the background (RESTORE_TEST=1), the data folder
#      is mounted read only,
#   3. a script inside it signs in, opens the chats, reads messages and opens files, as a person would (scripts/restore-full-check.mjs),
#   4. the container and the scratch folder are removed.
# Run it from the folder of docker-compose.yml:  sh scripts/restore-full.sh      Exit code 0 = the copy comes up and works.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
BACKUPS=${BACKUPS:-$HERE/backups}
DATA=${DATA:-$HERE/data}
SCRATCH=${SCRATCH:-$HERE/restore-scratch}
IMAGE=${IMAGE:-suhbat:latest}
NAME="restore-full-$$"

snap=$(ls "$BACKUPS" 2>/dev/null | grep -E '^db-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9-]+-[a-z]+\.db$' | sort | tail -1 || true)
[ -n "$snap" ] || { echo "no snapshot (db-*.db) in $BACKUPS"; exit 2; }
size=$(stat -c %s "$BACKUPS/$snap")
mkdir -p "$SCRATCH"
avail=$(df -P -B1 "$SCRATCH" | awk 'NR==2 {print $4}')
if [ "$avail" -lt $((size * 2)) ]; then echo "not enough room for the copy: need $((size * 2 / 1048576)) MB, have $((avail / 1048576)) MB"; exit 2; fi

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$SCRATCH"; }
trap cleanup EXIT INT TERM
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/db"
echo "snapshot: $snap ($((size / 1048576)) MB), copying ..."
nice -n 19 cp "$BACKUPS/$snap" "$SCRATCH/db/suhbat.db"
chmod -R a+rwX "$SCRATCH"

docker run -d --name "$NAME" --network none --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
  --memory 1g --cpus 1 --cpu-shares 128 \
  -e NODE_ENV=development -e OTP_MODE=dev -e HOST=0.0.0.0 -e PORT=3000 -e DATA_DIR=/data -e DB_DIR=/db -e RESTORE_TEST=1 \
  -e APP_SECRET=restore-test-only-secret-not-used-anywhere -e LOG_LEVEL=warn -e PUBLIC_URL=http://127.0.0.1:3000 \
  -v "$SCRATCH/db:/db" -v "$DATA:/data:ro" "$IMAGE" >/dev/null
echo "container $NAME is up on the copy, checking ..."
set +e
docker exec -i "$NAME" node --disable-warning=ExperimentalWarning --input-type=module - < "$HERE/scripts/restore-full-check.mjs"
code=$?
if [ "$code" -ne 0 ]; then echo "--- the log of the copy ---"; docker logs --tail 30 "$NAME" 2>&1; fi
exit "$code"
