#!/bin/sh
# Starts Printhub as an unprivileged user. Started as root (the default), it makes the data directory
# belong to PUID:PGID (default 10001:10001) and then runs the command as that user, so a bind-mounted
# folder needs no manual chown. Started as another user (`user:` in compose), it runs the command as is.
set -eu

data="${PRINTHUB_DATA_DIR:-/data}"

if [ "$(id -u)" != 0 ]; then
  exec "$@"
fi

uid="${PUID:-10001}"
gid="${PGID:-10001}"
case "$uid" in '' | *[!0-9]*) echo "printhub: PUID must be a number, got '$uid'" >&2; exit 1 ;; esac
case "$gid" in '' | *[!0-9]*) echo "printhub: PGID must be a number, got '$gid'" >&2; exit 1 ;; esac
if [ "$uid" = 0 ] || [ "$gid" = 0 ]; then
  echo "printhub: PUID and PGID must not be 0; Printhub does not run as root" >&2
  exit 1
fi

mkdir -p "$data"
# Only walk the whole tree when something in it belongs to someone else (first start, a changed PUID/PGID,
# or files restored as root).
if [ -n "$(find "$data" \( ! -user "$uid" -o ! -group "$gid" \) -print -quit)" ]; then
  echo "printhub: giving $data to $uid:$gid"
  chown -R "$uid:$gid" "$data"
fi

exec setpriv --reuid="$uid" --regid="$gid" --clear-groups -- "$@"
