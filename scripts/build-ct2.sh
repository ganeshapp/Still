#!/bin/sh
# Build the CPU translation engine locally. Only the linked C++ code and
# Notices.txt ship in the app. CMake, Ninja and model weights stay outside.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
mkdir -p "$root/artifacts/ct2-build"
cd "$root/artifacts/ct2-build"

arch=$(uname -m)
case "$arch" in
    arm64|x86_64) ;;
    *) echo "Still needs a native macOS arm64 or x86_64 build." >&2; exit 1 ;;
esac
export MACOSX_DEPLOYMENT_TARGET=12.0

# These universal developer tools are installed only in the ignored build
# folder. Pin CMake 3 since upstream uses policies removed from CMake 4.
if [ ! -x tools/cmake/data/bin/cmake ] || [ ! -x tools/bin/ninja ]; then
    python3 -m pip install --disable-pip-version-check --target ./tools --upgrade \
        --no-deps --only-binary=:all: --require-hashes -r /dev/stdin <<'EOF'
cmake==3.31.6 --hash=sha256:da9d4fd9abd571fd016ddb27da0428b10277010b23bb21e3678f8b9e96e1686e
ninja==1.11.1.4 --hash=sha256:b33923c8da88e8da20b6053e38deb433f53656441614207e01d283ad02c5e8e7
EOF
fi
export PATH="$PWD/tools/cmake/data/bin:$PWD/tools/bin:$PATH"

checkout_source() {
    if [ ! -d "$1" ]; then
        git clone --quiet --depth 1 --branch "$3" "https://github.com/$2.git" "$1"
    fi
    if [ "$(git -C "$1" rev-parse HEAD)" != "$4" ] ||
       ! git -C "$1" diff --quiet HEAD --ignore-submodules; then
        echo "Unexpected $1 sources. Move artifacts/ct2-build aside and retry." >&2
        exit 1
    fi
}
checkout_source ct2 OpenNMT/CTranslate2 v4.6.0 617405f4b050e994e829d527da6caa0e0030afe7
checkout_source sp google/sentencepiece v0.2.1 31646a467d2051eb904e0b45de3a73e91fe1c1e3
# The dependency commits are pinned by the checked CTranslate2 tree.
git -C ct2 submodule update --init --depth 1 third_party/spdlog
if [ "$arch" = x86_64 ]; then
    git -C ct2 submodule update --init --depth 1 third_party/cpu_features
fi

configure_runtime() {
    cmake -G Ninja -DCMAKE_OSX_DEPLOYMENT_TARGET=12.0 -DCMAKE_OSX_ARCHITECTURES="$arch" \
        "-DCMAKE_CXX_FLAGS:STRING=\"-ffile-prefix-map=$root=/still\"" \
        -DCMAKE_BUILD_TYPE=Release "$@"
}
configure_runtime -S ct2 -B ct2-build -DWITH_ACCELERATE=ON -DWITH_MKL=OFF \
    -DOPENMP_RUNTIME=NONE -DBUILD_CLI=OFF -DBUILD_SHARED_LIBS=OFF
configure_runtime -S sp -B sp-build -DSPM_ENABLE_SHARED=OFF -DSPM_ENABLE_TCMALLOC=OFF
cmake --build ct2-build --target ctranslate2 --parallel 4
cmake --build sp-build --target sentencepiece-static --parallel 4

stage=$(mktemp -d "$PWD/.link.XXXXXX")
trap 'rm -rf "$stage"' EXIT
xcrun clang++ -arch "$arch" -std=c++17 -O3 -fvisibility=hidden -mmacosx-version-min=12.0 \
    "-ffile-prefix-map=$root=/still" \
    -Ict2/include -Isp/src -c "$root/src-tauri/native/Translation.cpp" -o "$stage/Translation.o"
# Several upstream objects share a basename. Give each member a unique name
# so a Rust static-library repack or an archive extractor cannot lose one.
python3 - "$stage" <<'PY'
import os
import sys
from pathlib import Path

stage = Path(sys.argv[1])
objects = list(Path("ct2-build/CMakeFiles/ctranslate2.dir").rglob("*.o"))
objects += Path("ct2-build/third_party/cpu_features").rglob("*.o")
objects += Path("sp-build/src/CMakeFiles/sentencepiece-static.dir").rglob("*.o")
for obj in objects:
    os.link(obj, stage / "_".join(obj.parts))
PY
xcrun libtool -static -no_warning_for_no_symbols -o "$stage/libStillTranslate.a" "$stage"/*.o

{
    printf 'Still offline translation engine\n\nCTranslate2 4.6.0\n'
    cat ct2/LICENSE
    printf '\nJSON for Modern C++ 3.11.2 and BS::thread_pool_light 3.5.0\n'
    printf 'https://github.com/bshoshany/thread-pool\nCopyright (c) 2023 Barak Shoshany\n'
    grep 'SPDX-FileCopyrightText:' ct2/include/nlohmann/json.hpp | LC_ALL=C sort -u
    sed -n '/^Permission is hereby granted/,$p' ct2/LICENSE
    printf '\nhalf 2.2.0\n'
    head -15 ct2/include/half_float/half.hpp
    printf '\nspdlog\n'
    cat ct2/third_party/spdlog/LICENSE
    sed -n '1,/^ \*\//p' ct2/third_party/spdlog/include/spdlog/fmt/bundled/format.h
    if [ "$arch" = arm64 ]; then
        printf '\nneon_mathfun\n'
        head -26 ct2/third_party/neon_mathfun.h
    else
        printf '\ncpu_features\n'
        cat ct2/third_party/cpu_features/LICENSE
        for name in avx_mathfun avx512_mathfun; do
            sed -n '1,/^#include/{ /^#include/!p; }' "ct2/third_party/$name.h"
        done
    fi
    printf '\nSentencePiece 0.2.1\nCopyright 2016 Google Inc.\n'
    cat sp/LICENSE
    for library in absl darts_clone protobuf-lite esaxx; do
        printf '\n%s\n' "$library"
        cat "sp/third_party/$library/LICENSE"
    done
} > "$stage/Notices.txt"
mv "$stage/Notices.txt" Notices.txt
mv "$stage/libStillTranslate.a" libStillTranslate.a
echo "Built $PWD/libStillTranslate.a ($arch)"
