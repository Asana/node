#!/usr/bin/env bash
#
# Checks the source tree against asana-patches.env before a build, so a broken port fails in seconds
# rather than after the build. asana-verify-build.sh runs it too.
#
# Usage: asana-check-patch-sources.sh   (from anywhere; checks the tree this script is in)

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=asana-patches.env
. "$SCRIPT_DIR/asana-patches.env"
case "${ASYNC_CPU_PROFILE_FRAMES:-}" in
  required|skipped) ;;
  *) echo "ERROR: ASYNC_CPU_PROFILE_FRAMES in asana-patches.env must be required or skipped" >&2; exit 1 ;;
esac

walk="deps/v8/src/profiler/asana-async-frames-inl.h"
if [ "$ASYNC_CPU_PROFILE_FRAMES" = skipped ]; then
  if [ -e "$SCRIPT_DIR/$walk" ]; then
    echo "ERROR: asana-patches.env marks the async CPU profile frames patch skipped, but $walk is still" >&2
    echo "in the tree. Drop the patch commit or set the patch back to required." >&2
    exit 1
  fi
  exit 0
fi
if [ ! -f "$SCRIPT_DIR/$walk" ] || ! grep -q '#include "src/profiler/asana-async-frames-inl.h"' \
    "$SCRIPT_DIR/deps/v8/src/profiler/tick-sample.cc"; then
  echo "ERROR: asana-patches.env marks the async CPU profile frames patch required, but $walk is" >&2
  echo "missing or deps/v8/src/profiler/tick-sample.cc doesn't include it. Port the patch commit, or" >&2
  echo "skip the patch as asana2/third_party/node/UPGRADE.md in codez describes." >&2
  exit 1
fi

echo "=== Upstream code ported by the async CPU profile frames patch ==="
# The sampler's walk ports these case by case, and a case added upstream would only make samples
# quietly lose frames, which no test can notice.
isolate_cc="$SCRIPT_DIR/deps/v8/src/execution/isolate.cc"
upstream_functions=(IsBuiltinFunction IsBuiltinAsyncFulfillHandler IsBuiltinAsyncRejectHandler TryGetAsyncGenerator
  GetGeneratorBytecodeOffset AppendAsyncFrame CaptureAsyncStackTrace TryGetCurrentTaskPromise)
upstream_code=""
for fn in "${upstream_functions[@]}"; do
  # Prints each definition of $fn, from its signature to the closing brace at the same indent.
  if ! definition=$(awk -v name="$fn" '
      !inside && $0 ~ ("^ *[A-Za-z_][A-Za-z0-9_<>:,*& ]* " name "\\(") && $0 !~ /^ *return / {
        inside = 1; found = 1; match($0, /^ */); indent = substr($0, 1, RLENGTH)
      }
      inside { print; if ($0 == indent "}") inside = 0 }
      END { exit found ? 0 : 1 }' "$isolate_cc"); then
    echo "ERROR: couldn't find the definition of $fn in deps/v8/src/execution/isolate.cc. Find where upstream" >&2
    echo "moved or renamed it, update upstream_functions in asana-check-patch-sources.sh, and compare it with" >&2
    echo "the walk in $walk." >&2
    exit 1
  fi
  upstream_code+="$definition"$'\n'
done
upstream_hash=$(printf '%s' "$upstream_code" | sha256sum | cut -d' ' -f1)
if [ "$upstream_hash" != "${ASYNC_CPU_PROFILE_FRAMES_UPSTREAM_SHA256:-}" ]; then
  echo "ERROR: one of these functions in deps/v8/src/execution/isolate.cc changed since the async CPU" >&2
  echo "profile frames patch was last ported: ${upstream_functions[*]}." >&2
  echo "Compare them with the walk in $walk, port any new cases with a test scenario, then set" >&2
  echo "ASYNC_CPU_PROFILE_FRAMES_UPSTREAM_SHA256=$upstream_hash in asana-patches.env." >&2
  exit 1
fi
echo "unchanged ($upstream_hash)"
