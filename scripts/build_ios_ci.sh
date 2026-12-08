#!/usr/bin/env bash
# macOS CI / remote Mac build script for Tymp Studio iOS / iPadOS (.ipa / TestFlight)
# Usage:
#   ./scripts/build_ios_ci.sh [Release|Debug] [EXPORT_OPTIONS_PLIST]
set -euo pipefail

CONFIG="${1:-Release}"
EXPORT_PLIST="${2:-}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "=== 1. Building Vite frontend (assumes frontend/public/wasm/tymp-core.wasm is present) ==="
cd "$ROOT_DIR/frontend"
npm ci --prefer-offline || npm install
npm run build

echo "=== 2. Syncing Capacitor 7 iOS project ==="
cd "$ROOT_DIR/mobile"
npm ci --prefer-offline || npm install
if [ ! -d "$ROOT_DIR/mobile/ios" ]; then
  npx cap add ios
fi
npx cap sync ios

echo "=== 3. Archiving Xcode workspace ($CONFIG) ==="
ARCHIVE_PATH="$ROOT_DIR/dist/TympStudio.xcarchive"
mkdir -p "$ROOT_DIR/dist"
cd "$ROOT_DIR/mobile/ios/App"
if [ -f "Podfile" ] && command -v pod >/dev/null 2>&1; then
  pod install --repo-update
fi

if [ -d "App.xcworkspace" ]; then
  xcodebuild -workspace App.xcworkspace -scheme App -configuration "$CONFIG" \
    -destination "generic/platform=iOS" -archivePath "$ARCHIVE_PATH" archive
else
  xcodebuild -project App.xcodeproj -scheme App -configuration "$CONFIG" \
    -destination "generic/platform=iOS" -archivePath "$ARCHIVE_PATH" archive
fi

if [ -n "$EXPORT_PLIST" ] && [ -f "$EXPORT_PLIST" ]; then
  echo "=== 4. Exporting signed IPA ==="
  xcodebuild -exportArchive -archivePath "$ARCHIVE_PATH" \
    -exportPath "$ROOT_DIR/dist/ios-ipa" \
    -exportOptionsPlist "$EXPORT_PLIST"
  echo "[OK] IPA exported to $ROOT_DIR/dist/ios-ipa"
else
  echo "[OK] Archive created at $ARCHIVE_PATH (pass ExportOptions.plist as 2nd arg to export .ipa)"
fi
