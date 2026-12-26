#!/bin/sh
# Build with `deno task build` first. No packages are installed by this harness.
set -eu
task_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
task_build_dir=$(mktemp -d "${TMPDIR:-/tmp}/still-math-webkit.XXXXXX")
trap 'rm -rf "$task_build_dir"' EXIT HUP INT TERM
xcrun clang -fobjc-arc \
  "$task_root/tests/webkit_math.m" -o "$task_build_dir/StillMathWebKit" \
  -framework Cocoa -framework WebKit
"$task_build_dir/StillMathWebKit" --root "$task_root" "$@"
