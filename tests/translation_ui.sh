#!/bin/sh
# Run "deno task build" first. Exercise two window sizes and an unavailable engine.
set -eu
ui_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ui_tmp=$(mktemp -d "${TMPDIR:-/tmp}/still-translation-ui.XXXXXX")
trap 'rm -rf "$ui_tmp"' EXIT HUP INT TERM
cd "$ui_root"
mkdir -p artifacts
xcrun clang -fobjc-arc tests/translation_ui.m -o "$ui_tmp/StillTranslationUI" -framework Cocoa -framework WebKit
if [ "$#" -eq 0 ]; then
  "$ui_tmp/StillTranslationUI" normal
  "$ui_tmp/StillTranslationUI" compact
  "$ui_tmp/StillTranslationUI" unavailable
else
  "$ui_tmp/StillTranslationUI" "$@"
fi
