#!/bin/bash
# Builds the patched PGlite engine into engine/custom/. Needs Docker, here or on BUILD_HOST (over ssh).
# Usage: [BUILD_HOST=host] [BUILD_DIR=dir under ~] [JOBS=5] tools/build-engine.sh <patched postgres-pglite checkout>
set -euo pipefail
SOURCE=$(realpath "$1")
ROOT=$(realpath "$(dirname "$0")/..")
JOBS=${JOBS:-5}
IMAGE=electricsql/pglite-builder:6.0.12-1
REMOTE_DIR=${BUILD_DIR:-pg-fanout-build}

on_host() { if [ -n "${BUILD_HOST:-}" ]; then ssh -o ServerAliveInterval=15 "$BUILD_HOST" "$1"; else (cd ~ && bash -c "$1"); fi; }
if [ -n "${BUILD_HOST:-}" ]; then DEST="$BUILD_HOST:$REMOTE_DIR"; else DEST="$HOME/$REMOTE_DIR"; fi

rsync -a --exclude .git "$SOURCE/" "$DEST/"
rsync -a "$ROOT/tools/build-engine-in-docker.sh" "$DEST/"

# Detached, so a dropped connection cannot kill the build.
on_host "cd $REMOTE_DIR && mkdir -p dist && rm -f build.exit && setsid nohup bash -c '
  docker run --rm --cpus $JOBS --memory 10g -e JOBS=$JOBS -e PGLITE_VERSION=0.5.10 --workdir=\$PWD \
    -v \$PWD:\$PWD:rw -v \$PWD/dist:/pglite:rw $IMAGE ./build-engine-in-docker.sh; echo \$? > build.exit' > build.log 2>&1 < /dev/null &"
on_host "cd $REMOTE_DIR && until [ -f build.exit ]; do sleep 3; done; tail -n 25 build.log | cut -c1-300; exit \$(cat build.exit)"

mkdir -p "$ROOT/engine/custom"
rsync -a "$DEST/dist/bin/pglite.wasm" "$DEST/dist/bin/pglite.js" "$DEST/dist/bin/pglite.data" "$ROOT/engine/custom/"
ls -la "$ROOT/engine/custom"
