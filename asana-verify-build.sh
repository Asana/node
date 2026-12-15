#!/usr/bin/env bash
#
# Verifies an Asana Node.js build before it is published:
#   1. The binary only needs glibc/libstdc++ symbol versions available on Ubuntu 22.04,
#      the oldest platform that runs the LunaServer Node toolchain (sandboxes and EngFlow
#      remote-execution workers).
#   2. asana-smoke-test.js passes on stock Ubuntu 22.04 and on Wolfi, the base of the
#      LunaServer images, with every symbol resolved at load time (LD_BIND_NOW).
#   3. The patches that asana-patches.env marks required are present and pass their tests.
#
# Usage: asana-verify-build.sh <node-install-dir> [--fips]
#
# <node-install-dir> is the DESTDIR passed to `make install`, i.e. it contains usr/local/bin/node.
# Requires docker and binutils.

set -euo pipefail

INSTALL_DIR=$(cd "$1" && pwd)
FLAVOR=${2:-}
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
NODE_BIN="$INSTALL_DIR/usr/local/bin/node"
EXPECTED_NODE_MAJOR=$(grep '#define NODE_MAJOR_VERSION' "$SCRIPT_DIR/src/node_version.h" | awk '{print $3}')
# shellcheck source=asana-patches.env
. "$SCRIPT_DIR/asana-patches.env"
"$SCRIPT_DIR/asana-check-patch-sources.sh"

MAX_GLIBC=2.35
MAX_GLIBCXX=3.4.30
MAX_CXXABI=1.3.13
MAX_OPENSSL=3.0.0

SMOKE_ARGS=""
UBUNTU_PACKAGES=""
WOLFI_PACKAGES="libstdc++ libgcc"
if [ "$FLAVOR" = "--fips" ]; then
  SMOKE_ARGS="--fips"
  UBUNTU_PACKAGES="libssl3"
  WOLFI_PACKAGES="$WOLFI_PACKAGES libssl3 libcrypto3"
fi

test -x "$NODE_BIN" || { echo "ERROR: $NODE_BIN not found" >&2; exit 1; }

max_symbol_version() {
  objdump -T "$NODE_BIN" | grep -o "$1_[0-9][0-9.]*" | sed "s/^$1_//" | sort -uV | tail -1
}

check_symbol_version() {
  local prefix=$1 limit=$2 found
  found=$(max_symbol_version "$prefix")
  echo "Highest $prefix symbol version required: ${found:-none} (limit $limit)"
  if [ -n "$found" ] && [ "$(printf '%s\n%s\n' "$found" "$limit" | sort -V | tail -1)" != "$limit" ]; then
    echo "ERROR: node requires ${prefix}_$found, newer than ${prefix}_$limit on Ubuntu 22.04" >&2
    objdump -T "$NODE_BIN" | grep "${prefix}_$found" | head -20 >&2
    exit 1
  fi
}

echo "=== Dynamic dependencies ==="
objdump -p "$NODE_BIN" | grep NEEDED

echo "=== Symbol versions ==="
check_symbol_version GLIBC "$MAX_GLIBC"
check_symbol_version GLIBCXX "$MAX_GLIBCXX"
check_symbol_version CXXABI "$MAX_CXXABI"
if [ "$FLAVOR" = "--fips" ]; then
  # Ubuntu 22.04 ships OpenSSL 3.0.2.
  check_symbol_version OPENSSL "$MAX_OPENSSL"
fi

echo "=== Position-independent executable ==="
if ! readelf -h "$NODE_BIN" | grep -q 'Type: *DYN'; then
  echo "ERROR: node isn't a position-independent executable, so ASLR can't randomize its code" >&2
  readelf -h "$NODE_BIN" | grep 'Type:' >&2
  exit 1
fi
echo "node is a position-independent executable"

if objdump -p "$NODE_BIN" | grep NEEDED | grep -q libatomic; then
  UBUNTU_PACKAGES="$UBUNTU_PACKAGES libatomic1"
  WOLFI_PACKAGES="$WOLFI_PACKAGES libatomic"
fi

run_smoke_test() {
  local image=$1 setup=$2 extra=${3:-}
  echo "=== Smoke test on $image ==="
  docker run --rm \
    -v "$INSTALL_DIR:/opt/node:ro" \
    -v "$SCRIPT_DIR/asana-smoke-test.js:/opt/asana-smoke-test.js:ro" \
    -v "$SCRIPT_DIR/asana-async-cpu-profile-test.js:/opt/asana-async-cpu-profile-test.js:ro" \
    -e LD_BIND_NOW=1 \
    -e EXPECTED_NODE_MAJOR="$EXPECTED_NODE_MAJOR" \
    "$image" \
    sh -c "set -e; $setup /opt/node/usr/local/bin/node /opt/asana-smoke-test.js $SMOKE_ARGS; $extra"
}

# "<node flags>|<test args>". Each run checks the sampled stacks against Error.stack; the JIT and
# GC stress variants cover the frame types and object moves the sampler's heap reads must survive.
ASYNC_FRAMES_RUNS=(
  "|"
  "--stack-trace-limit=1000 --no-wasm-code-gc --expose-gc|"
  "--always-sparkplug|"
  "--stress-maglev|"
  "--jitless|"
  "--stress-compaction|--soak 20"
  "--stress-incremental-marking --stress-scavenge=50|--soak 20"
)

# Prints the shell commands that run the async frame tests, for run_smoke_test.
async_frames_commands() {
  local commands="" run flags args
  if [ "$ASYNC_CPU_PROFILE_FRAMES" = skipped ]; then
    # An untested patch must not ship: LunaServer would still find and enable its flag.
    echo "echo 'Skipping the async CPU profile frame tests: asana-patches.env marks the patch skipped';" \
      "if /opt/node/usr/local/bin/node --v8-options | grep -q -- --asana-cpu-profiler-async-frames; then" \
      "echo 'ERROR: asana-patches.env marks the async CPU profile frames patch skipped, but node still has" \
      "--asana-cpu-profiler-async-frames. Drop the patch commit or set the patch back to required.' >&2; exit 1; fi"
    return
  fi
  for run in "$@"; do
    flags=${run%%|*} args=${run#*|}
    commands="$commands echo '=== Async CPU profile frames: node $flags'; /opt/node/usr/local/bin/node $flags /opt/asana-async-cpu-profile-test.js $args;"
  done
  echo "$commands"
}

UBUNTU_SETUP=""
if [ -n "${UBUNTU_PACKAGES// /}" ]; then
  UBUNTU_SETUP="apt-get update -qq && apt-get install -y -qq --no-install-recommends $UBUNTU_PACKAGES >/dev/null;"
fi
run_smoke_test ubuntu:22.04 "$UBUNTU_SETUP" "$(async_frames_commands "${ASYNC_FRAMES_RUNS[@]}")"
run_smoke_test cgr.dev/chainguard/wolfi-base "apk add --no-cache -q $WOLFI_PACKAGES;" "$(async_frames_commands "|")"

echo "=== Build verified ==="
