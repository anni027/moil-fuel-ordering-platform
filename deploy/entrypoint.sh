#!/bin/sh
# Mounted disks (Render, Docker volumes) are often root-owned. Fix ownership, then drop privileges for the app process.
set -e
mkdir -p "$DATA_DIR" "$BACKUP_DIR"
chown -R 10001:10001 "$DATA_DIR" "$BACKUP_DIR" 2>/dev/null || true
exec setpriv --reuid=10001 --regid=10001 --init-groups "$@"
