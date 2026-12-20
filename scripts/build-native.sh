#!/usr/bin/env bash
# Builds plugins with a native (Kotlin) part (plugins/<name>/src/main) into plugin.jar.
# Runs on GitHub Actions. The Valenced API lives in GitHub Packages and needs a token,
# so instead the API (core + android api) is built from Valenced source and published to local Maven.
#   Output: plugins/<name>/build/plugin.jar
set -euo pipefail

VALENCED_REF=706dae437058922a10246a1df0a614328db79a5c   # Valenced/valenced 1.2.1 (api 1.0.0)
TEMPLATE_REF=9a4f9187137a75d86fe552d0e594889a6e6fd7e5   # Valenced/valenced-plugin-template
TEMPLATE_REPO=Valenced/valenced-plugin-template

ROOT=$(pwd)
NATIVES=()
for d in plugins/*/; do
    [ -d "$d/src/main" ] && NATIVES+=("$(basename "$d")")
done
if [ ${#NATIVES[@]} -eq 0 ]; then
    echo "No native plugins"
    exit 0
fi
echo "Native plugins: ${NATIVES[*]}"

# 0. Build the Rust part (plugins/<name>/rust/Cargo.toml) into Android .so files and
#    put them in src/main/resources/native/<ABI>/ (they go into plugin.jar too).
#    arm64 is required; armv7 may fail and is skipped (those devices use the Kotlin path)
build_rust() { # <plugin>
    local n=$1 crate="plugins/$1/rust"
    local ndk=${ANDROID_NDK_LATEST_HOME:-${ANDROID_NDK_HOME:-}}
    [ -n "$ndk" ] || { echo "::error title=$n::Android NDK not found"; return 1; }
    local tc="$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin"
    local lib
    lib=$(sed -n '/^\[lib\]/,/^\[/s/^name *= *"\(.*\)"/\1/p' "$crate/Cargo.toml")
    [ -n "$lib" ] || lib=$(sed -n 's/^name *= *"\(.*\)"/\1/p' "$crate/Cargo.toml" | head -1)
    local spec
    for spec in "aarch64-linux-android arm64-v8a aarch64-linux-android24 required" "armv7-linux-androideabi armeabi-v7a armv7a-linux-androideabi24 optional"; do
        set -- $spec
        local triple=$1 abi=$2 cc=$3 need=$4
        local up=${triple^^}; up=${up//-/_}
        rustup target add "$triple" >/dev/null 2>&1 || true
        if env "CC_${triple//-/_}=$tc/$cc-clang" "AR_${triple//-/_}=$tc/llvm-ar" "CARGO_TARGET_${up}_LINKER=$tc/$cc-clang" \
            cargo build --release --lib --target "$triple" --manifest-path "$crate/Cargo.toml"; then
            mkdir -p "plugins/$n/src/main/resources/native/$abi"
            cp "$crate/target/$triple/release/lib$lib.so" "plugins/$n/src/main/resources/native/$abi/"
            echo "✓ $n: lib$lib.so ($abi)"
        elif [ "$need" = required ]; then
            echo "::error title=$n::Rust build failed for $abi"
            return 1
        else
            echo "::warning title=$n::Rust build failed for $abi (that ABI uses the Kotlin fallback)"
        fi
    done
}
for d in plugins/*/; do
    n=$(basename "$d")
    if [ -f "$d/rust/Cargo.toml" ] && [ -d "$d/src/main" ]; then
        build_rust "$n" || exit 1
    fi
done

WORK=${RUNNER_TEMP:-/tmp}/freestyle-native
rm -rf "$WORK" && mkdir -p "$WORK"

fetch() { # <repo> <ref> <dir>
    git init -q "$3"
    git -C "$3" fetch -q --depth 1 "https://github.com/$1" "$2"
    git -C "$3" checkout -q FETCH_HEAD
}

# Downloading the Gradle distribution sometimes fails (github.com 504, services.gradle.org timeout).
# If one fails, switch to the other URL. The downloaded distribution stays in ~/.gradle for reuse next time
warm_gradle() { # <dir>
    local props="$1/gradle/wrapper/gradle-wrapper.properties"
    [ -f "$props" ] || return 0
    local v
    v=$(sed -n 's/.*gradle-\([0-9.]*\)-\(bin\|all\)\.zip.*/\1-\2/p' "$props")
    local urls=("https\\://services.gradle.org/distributions/gradle-$v.zip" "https\\://github.com/gradle/gradle-distributions/releases/download/v${v%-*}/gradle-$v.zip")
    for i in 1 2 3; do
        for u in "${urls[@]}"; do
            sed -i "s#^distributionUrl=.*#distributionUrl=$u#" "$props"
            (cd "$1" && timeout 300 ./gradlew --no-daemon -q --version >/dev/null 2>&1) && return 0
            echo "gradle download failed from $u, trying another"
        done
        sleep 10
    done
    return 1
}

# 1. Valenced API → ~/.m2 (core and android api must be published together at the same version)
fetch Valenced/valenced "$VALENCED_REF" "$WORK/valenced"
warm_gradle "$WORK/valenced"
(cd "$WORK/valenced" && ./gradlew --no-daemon -q :core:publishToMavenLocal :android:api:publishToMavenLocal)

# 2. Put the plugins into the template (examples removed, local Maven instead of GitHub Packages)
fetch "$TEMPLATE_REPO" "$TEMPLATE_REF" "$WORK/tpl"
rm -rf "$WORK/tpl/plugins"/* "$WORK/tpl/themes"/*
warm_gradle "$WORK/tpl"
python3 - "$WORK/tpl/settings.gradle.kts" <<'EOF'
import re, sys
p = sys.argv[1]
s = open(p).read()
s = re.sub(r'\n\s*// The Valenced plugin API is published to GitHub Packages\.\n\s*maven \{\n.*?\n        \}\n', '\n', s, flags=re.S)
s = s.replace('dependencyResolutionManagement {\n    repositories {\n', 'dependencyResolutionManagement {\n    repositories {\n        mavenLocal()\n', 1)
assert 'mavenLocal()' in s and 'maven.pkg.github.com' not in s, s
open(p, 'w').write(s)
EOF
for n in "${NATIVES[@]}"; do
    mkdir -p "$WORK/tpl/plugins/$n"
    cp "plugins/$n/manifest.json" "$WORK/tpl/plugins/$n/"
    cp -r "plugins/$n/src" "$WORK/tpl/plugins/$n/"
done

# 3. Compile to DEX
FAILED=0
cd "$WORK/tpl"
for n in "${NATIVES[@]}"; do
    LOG="$WORK/$n.log"
    if ./gradlew --no-daemon ":plugins:$n:dexJar" >"$LOG" 2>&1; then
        mkdir -p "$ROOT/plugins/$n/build"
        cp "plugins/$n/build/outputs/plugin/plugin.jar" "$ROOT/plugins/$n/build/plugin.jar"
        echo "✓ $n: plugin.jar"
    else
        FAILED=1
        echo "✗ $n: build failed"
        # Compile errors as Actions annotations (visible in the run summary)
        grep -E '^e: ' "$LOG" | head -20 | while IFS= read -r line; do
            echo "::error title=$n::${line#e: }"
        done
        tail -60 "$LOG"
    fi
done
exit $FAILED
