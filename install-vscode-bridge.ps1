# Đóng gói vscode-bridge\ thành .vsix và cài vào VS Code (bản Windows của install-vscode-bridge.sh).
# Chạy:  powershell -ExecutionPolicy Bypass -File install-vscode-bridge.ps1
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$code = Get-Command code -ErrorAction SilentlyContinue
if (-not $code) {
  Write-Error 'Không tìm thấy lệnh "code". Trong VS Code: Ctrl+Shift+P → "Shell Command: Install code command in PATH", hoặc cài lại VS Code có chọn "Add to PATH".'
}

$version = (Get-Content -Raw -LiteralPath 'vscode-bridge\package.json' | ConvertFrom-Json).version
New-Item -ItemType Directory -Force -Path 'build' | Out-Null
$vsix = Join-Path (Resolve-Path 'build') 'godi-runner-bridge.vsix'
if (Test-Path -LiteralPath $vsix) { Remove-Item -LiteralPath $vsix }

$contentTypes = '<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json"/><Default Extension=".js" ContentType="application/javascript"/><Default Extension=".vsixmanifest" ContentType="text/xml"/></Types>'
$manifest = @"
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="godi-runner-bridge" Version="$version" Publisher="local" />
    <DisplayName>Godi Runner Bridge</DisplayName>
    <Description xml:space="preserve">Cho Godi Runner bật/tắt debugger trong VS Code.</Description>
    <Categories>Debuggers</Categories>
    <Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.80.0" /></Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" /></Assets>
</PackageManifest>
"@

# Tên entry trong .vsix phải dùng dấu "/" — ghi tay từng entry thay vì nén cả thư mục.
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$zip = [System.IO.Compression.ZipFile]::Open($vsix, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  $textEntries = @{ '[Content_Types].xml' = $contentTypes; 'extension.vsixmanifest' = $manifest }
  foreach ($name in $textEntries.Keys) {
    $writer = New-Object System.IO.StreamWriter($zip.CreateEntry($name).Open(), $utf8NoBom)
    $writer.Write($textEntries[$name])
    $writer.Dispose()
  }
  foreach ($file in @('package.json', 'extension.js')) {
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Resolve-Path -LiteralPath (Join-Path 'vscode-bridge' $file)).Path, "extension/$file") | Out-Null
  }
} finally {
  $zip.Dispose()
}

& $code.Source --install-extension $vsix --force
Write-Host '✓ Đã cài Godi Runner Bridge. Nếu VS Code đang mở: Ctrl+Shift+P → "Developer: Reload Window".'
