#!/bin/sh
# Builds build/Pot.app from the PotMac Swift package (ad-hoc signed by default; set CODE_SIGN_IDENTITY for Developer ID).
set -eu
cd "$(dirname "$0")/.."

config="${CONFIG:-debug}"
swift build -c "$config"
bin="$(swift build -c "$config" --show-bin-path)/PotMac"

if [ ! -f build/AppIcon.icns ] || [ scripts/make-icon.swift -nt build/AppIcon.icns ]; then
	rm -rf build/AppIcon.iconset
	mkdir -p build
	swift scripts/make-icon.swift build/AppIcon.iconset
	iconutil -c icns build/AppIcon.iconset -o build/AppIcon.icns
fi

app="build/Pot.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$bin" "$app/Contents/MacOS/Pot"
chmod 755 "$app/Contents/MacOS/Pot"
cp Resources/Info.plist "$app/Contents/Info.plist"
cp build/AppIcon.icns "$app/Contents/Resources/AppIcon.icns"

# Stamp current macOS SDK version so AppKit renders modern window chrome instead of legacy deployment-target metrics.
if command -v vtool >/dev/null 2>&1 && command -v xcrun >/dev/null 2>&1; then
	sdk_ver="$(xcrun --sdk macosx --show-sdk-version 2>/dev/null || true)"
	if [ -n "$sdk_ver" ]; then
		vtool -set-build-version macos 14.0 "$sdk_ver" -replace -output "$app/Contents/MacOS/Pot" "$app/Contents/MacOS/Pot" 2>/dev/null || true
	fi
fi

if [ -n "${CODE_SIGN_IDENTITY:-}" ]; then
	codesign --force --options runtime --timestamp --sign "$CODE_SIGN_IDENTITY" "$app"
else
	codesign --force --sign - "$app"
fi

echo "$app"
