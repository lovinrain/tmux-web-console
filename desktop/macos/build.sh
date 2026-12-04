#!/usr/bin/env bash
set -euo pipefail

if [[ $(uname -s) != Darwin ]]; then
    echo "Build Muxdeck.app on macOS with the Xcode Command Line Tools." >&2
    exit 1
fi

source_dir=$(cd -- "$(dirname -- "$0")" && pwd)
output_dir=${1:-"$source_dir/../../build/macos"}
mkdir -p -- "$output_dir"
output_dir=$(cd -- "$output_dir" && pwd)
if [[ -e "$output_dir/Muxdeck.app" || -L "$output_dir/Muxdeck.app" ]]; then
    echo "Muxdeck.app already exists in $output_dir. Choose a new output directory." >&2
    exit 1
fi

build_dir=$(mktemp -d "$output_dir/.muxdeck-build.XXXXXX")
trap 'rm -rf -- "$build_dir"' EXIT
bundle="$build_dir/Muxdeck.app"
mkdir -p -- "$bundle/Contents/MacOS"
cp -- "$source_dir/Info.plist" "$bundle/Contents/Info.plist"

sdk=$(xcrun --sdk macosx --show-sdk-path)
for arch in arm64 x86_64; do
    xcrun swiftc -sdk "$sdk" -target "$arch-apple-macos13.0" -parse-as-library -O \
        "$source_dir/MuxdeckApp.swift" "$source_dir/BrowserWindow.swift" -o "$build_dir/Muxdeck-$arch"
done
xcrun lipo -create "$build_dir/Muxdeck-arm64" "$build_dir/Muxdeck-x86_64" -output "$bundle/Contents/MacOS/Muxdeck"
codesign --force --sign - "$bundle"
codesign --verify --strict "$bundle"
mv -- "$bundle" "$output_dir/"
printf '%s\n' "$output_dir/Muxdeck.app"
