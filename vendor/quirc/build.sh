#!/bin/sh
# Optional rebuild of the bundled WASM. Run with Zig 0.13.0 on PATH.
set -eu
cd "$(dirname "$0")"
lib=$(zig env | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).lib_dir")
inc=$lib/libc/include
zig cc -target wasm32-wasi -O3 -DNDEBUG -DQUIRC_MAX_REGIONS=2048 -nostdlib -Wl,--no-entry \
  -isystem "$inc/wasm-wasi-musl" -isystem "$inc/generic-musl" \
  -isystem "$inc/wasm32-wasi-any" -isystem "$inc/any-wasi-any" \
  -mbulk-memory -fno-math-errno -Wl,--export-memory \
  -Wl,-z,stack-size=196608 -Wl,--strip-all \
  -o ../quirc.wasm adapter.c identify.c decode.c version_db.c
