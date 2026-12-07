#!/bin/sh
# printhub-backup [--no-timelapses]
#
# Writes <data dir>/backups/printhub-<UTC time>.tar.gz while Printhub keeps running: a consistent copy of the
# database (SQLite's online backup) plus everything else in the data directory except earlier backups and
# unfinished uploads. Run it in the container:
#   docker compose exec printhub printhub-backup
# The archive belongs to the data directory's owner, so it can be copied or deleted without sudo.
set -eu

data="${PRINTHUB_DATA_DIR:-/data}"

if [ "$(id -u)" = 0 ]; then
  exec setpriv --reuid="$(stat -c %u "$data")" --regid="$(stat -c %g "$data")" --clear-groups -- "$0" "$@"
fi

timelapses=yes
for arg in "$@"; do
  case "$arg" in
    --no-timelapses) timelapses=no ;;
    -h | --help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "printhub-backup: unknown option '$arg' (try --help)" >&2; exit 64 ;;
  esac
done

if [ ! -f "$data/printhub.db" ]; then
  echo "printhub-backup: no database at $data/printhub.db" >&2
  exit 1
fi

out="$data/backups"
mkdir -p "$out"
name="printhub-$(date -u +%Y%m%d-%H%M%S).tar.gz"
work="$(mktemp -d "$out/.work-XXXXXX")"
trap 'rm -rf "$work"' EXIT INT TERM

node /app/apps/server/dist/backup.js "$data/printhub.db" "$work/printhub.db"

set -- --exclude=./printhub.db --exclude=./printhub.db-wal --exclude=./printhub.db-shm \
  --exclude=./backups --exclude=./files/.tmp
[ "$timelapses" = yes ] || set -- "$@" --exclude=./timelapses
tar -cf "$work/archive.tar" -C "$data" "$@" .
tar -rf "$work/archive.tar" -C "$work" printhub.db
gzip -c "$work/archive.tar" > "$work/$name"

# Never replace an earlier backup, even one taken in the same second.
final="$out/$name"
n=2
while [ -e "$final" ]; do
  final="$out/${name%.tar.gz}-$n.tar.gz"
  n=$((n + 1))
done
mv "$work/$name" "$final"

echo "$final"
