#!/bin/zsh
# Đóng gói vscode-bridge/ thành .vsix và cài vào VS Code. Chạy lại sau khi sửa extension.
set -e
cd "$(dirname "$0")"
CODE="$(command -v code || echo '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code')"
TMP="build/vsix"
rm -rf "$TMP" && mkdir -p "$TMP/extension"
cp vscode-bridge/package.json vscode-bridge/extension.js "$TMP/extension/"
VERSION=$(node -p "require('./vscode-bridge/package.json').version")

cat > "$TMP/[Content_Types].xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json"/><Default Extension=".js" ContentType="application/javascript"/><Default Extension=".vsixmanifest" ContentType="text/xml"/></Types>
XML
cat > "$TMP/extension.vsixmanifest" <<XML
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="godi-runner-bridge" Version="$VERSION" Publisher="local" />
    <DisplayName>Godi Runner Bridge</DisplayName>
    <Description xml:space="preserve">Cho Godi Runner bật/tắt debugger trong VS Code.</Description>
    <Categories>Debuggers</Categories>
    <Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.80.0" /></Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" /></Assets>
</PackageManifest>
XML

VSIX="$PWD/build/godi-runner-bridge.vsix"
rm -f "$VSIX"
(cd "$TMP" && zip -qr "$VSIX" "[Content_Types].xml" extension.vsixmanifest extension)
rm -rf "$TMP"
"$CODE" --install-extension "$VSIX" --force
echo "✓ Đã cài Godi Runner Bridge. Nếu VS Code đang mở: ⇧⌘P → 'Developer: Reload Window'."
