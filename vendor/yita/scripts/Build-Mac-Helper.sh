#!/bin/bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
output_root="${1:?Usage: Build-Mac-Helper.sh output-directory}"
if [[ "${CAPSIO_HELPER_BRAND:-}" == "capsio" ]]; then
  bundle_name="CapsioTranslateHelper.app"
  exec_name="CapsioTranslateHelper"
  bundle_id="com.capsio.desktop.translate-helper"
  display_name="Capsio Translate Helper"
else
  bundle_name="Yita.Native.Mac.Helper.app"
  exec_name="Yita.Native.Mac.Helper"
  bundle_id="com.yita.desktop.native-helper"
  display_name="Yita Native Helper"
fi
helper_app="$output_root/$bundle_name"
helper_binary="$helper_app/Contents/MacOS/$exec_name"
architecture="$(uname -m)"
sdk_path="$(xcrun --sdk macosx --show-sdk-path)"

mkdir -p "$helper_app/Contents/MacOS"
sed \
  -e "s|com.yita.desktop.native-helper|$bundle_id|g" \
  -e "s|Yita Native Helper|$display_name|g" \
  -e "s|Yita.Native.Mac.Helper|$exec_name|g" \
  "$repo_root/src/Yita.Native.Mac.Helper/Info.plist" > "$helper_app/Contents/Info.plist"
xcrun swiftc -swift-version 5 -O -warnings-as-errors -sdk "$sdk_path" \
  -target "$architecture-apple-macos12.0" \
  "$repo_root/src/Yita.Native.Mac.Helper/SelectionReader.swift" \
  "$repo_root/src/Yita.Native.Mac.Helper/SelectionSelfTests.swift" \
  "$repo_root/src/Yita.Native.Mac.Helper/ClipboardSelectionReader.swift" \
  "$repo_root/src/Yita.Native.Mac.Helper/ClipboardSelfTests.swift" \
  "$repo_root/src/Yita.Native.Mac.Helper/HelperRequestControl.swift" \
  "$repo_root/src/Yita.Native.Mac.Helper/NativeInput.swift" \
  "$repo_root/src/Yita.Native.Mac.Helper/InputSelfTests.swift" \
  "$repo_root/src/Yita.Native.Mac.Helper/main.swift" -o "$helper_binary" \
  -framework AppKit -framework ApplicationServices -framework Carbon
plutil -lint "$helper_app/Contents/Info.plist"
# Capsio signs with a fixed identity (APPLE_SIGNING_IDENTITY) when one is set, so
# macOS keeps Accessibility and Input Monitoring grants across updates; ad hoc otherwise.
identity="${APPLE_SIGNING_IDENTITY:--}"
codesign --force --sign "$identity" --identifier "$bundle_id" "$helper_app"
codesign --verify --strict "$helper_app"
printf 'Built helper (%s): %s\n' "$identity" "$helper_app"
