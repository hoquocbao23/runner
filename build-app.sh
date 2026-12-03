#!/bin/zsh
# Build "Godi Runner.app". Dùng:  ./build-app.sh            → build vào godi-runner/build/
#                                 ./build-app.sh --install  → build rồi copy vào /Applications
set -e
cd "$(dirname "$0")"
RUNNER_DIR="$(pwd)"
APP="build/Godi Runner.app"
TMP="build/tmp"

rm -rf "$APP" "$TMP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$TMP"

echo "→ Compile Swift"
swiftc -O -swift-version 5 -o "$APP/Contents/MacOS/GodiRunner" mac/main.swift

echo "→ Icon"
swift mac/make-icon.swift "$TMP/AppIcon.iconset"
iconutil -c icns -o "$APP/Contents/Resources/AppIcon.icns" "$TMP/AppIcon.iconset"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Godi Runner</string>
  <key>CFBundleDisplayName</key><string>Godi Runner</string>
  <key>CFBundleIdentifier</key><string>local.godi.runner</string>
  <key>CFBundleExecutable</key><string>GodiRunner</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>GodiRunnerPort</key><integer>4000</integer>
  <key>GodiRunnerDir</key><string>${RUNNER_DIR}</string>
</dict></plist>
PLIST

codesign --force --deep -s - "$APP" >/dev/null 2>&1
rm -rf "$TMP"
echo "✓ Đã build: $RUNNER_DIR/$APP"

if [[ "$1" == "--install" ]]; then
  rm -rf "/Applications/Godi Runner.app"
  cp -R "$APP" /Applications/
  echo "✓ Đã cài vào /Applications/Godi Runner.app"
fi
