#!/bin/bash
# Runs inside electricsql/pglite-builder, in a patched postgres-pglite checkout. Output: /pglite/bin/pglite.*
# Upstream's build-pglite.sh minus contrib, other extensions and pg_dump, and with a capped make -j.
# No -u: upstream's fragments read unset variables.
set -eo pipefail
JOBS=${JOBS:-5}

# Reuse upstream's flags and ./configure call exactly: everything before its first make.
sed '/^# Step 2:/,$d' build-pglite.sh > /tmp/configure-only.sh
echo 'export PGLITE_CFLAGS' >> /tmp/configure-only.sh
source /tmp/configure-only.sh

build() { emmake make PORTNAME=emscripten -j "$JOBS" "$@"; }
build -C src/backend generated-headers
for dir in src/common src/port src/timezone src/backend src/backend/snowball src/include src/interfaces/libpq src/pl/plpgsql src/makefiles; do
  build -C "$dir" all
done
for dir in src/include src/timezone src/backend src/backend/snowball src/pl/plpgsql src/makefiles; do
  emmake make PORTNAME=emscripten -C "$dir" install
done

build -C src/backend pglite-exported-functions
# Exported for C++ extensions, which are not built here. They need JavaScript exceptions, which cannot be paused through.
sed -i -E '/^_*(cxa_(throw|rethrow|begin_catch|end_catch)|resumeException)$/d' /install/pglite/exported_functions.txt

# Reuse upstream's link flags: its step 6 up to the make calls.
sed -n '/^# Step 6:/,/^# Building pglite itself/p' build-pglite.sh > /tmp/link-flags.sh
source /tmp/link-flags.sh
POSTGRES_PGLITE_FLAGS="$PGLITE_CFLAGS $POSTGRES_PGLITE_FLAGS" emmake make PORTNAME=emscripten -C src/backend -j "$JOBS" pglite
emmake make PORTNAME=emscripten -C src/backend install-pglite
ls -la /pglite/bin
