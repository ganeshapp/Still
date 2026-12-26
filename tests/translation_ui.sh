#!/bin/sh
# Run "deno task build" first. Pass "palette" and "palette-compact" to
# exercise just the appearance settings in the two window sizes.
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
  "$ui_tmp/StillTranslationUI" palette
  "$ui_tmp/StillTranslationUI" palette-compact
else
  "$ui_tmp/StillTranslationUI" "$@"
fi
