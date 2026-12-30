# Per-user (HKCU) registration for the disposable native host prototype.
# Windows-first, Chrome only. Run manually in a disposable profile
# setup; never run by CI, the extension, or an installer in slice 1.
# Usage:
#   .\register-windows.ps1 -ExtensionId <32 chars a-p> -LauncherPath <abs path to host-launcher.cmd>
#   .\register-windows.ps1 -Unregister
param(
  [string]$ExtensionId,
  [string]$LauncherPath,
  [switch]$Unregister
)
$ErrorActionPreference = "Stop"
$HostName = "dev.benbis.glotterfly.prototype"
$RegistryKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
$InstallDir = Join-Path $env:LOCALAPPDATA "GlotterflyPrototype"
$ManifestPath = Join-Path $InstallDir "$HostName.json"

if ($Unregister) {
  Remove-Item -Path $RegistryKey -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -Path $ManifestPath -Force -ErrorAction SilentlyContinue
  Write-Output "Unregistered $HostName and removed $ManifestPath"
  exit 0
}

if ($ExtensionId -notmatch '^[a-p]{32}$') {
  throw "ExtensionId must be the exact 32 character extension id (a-p). Record which id was registered."
}
if (-not $LauncherPath -or -not (Test-Path -LiteralPath $LauncherPath)) {
  throw "LauncherPath must exist. Pass the absolute path to host-launcher.cmd."
}
$ResolvedLauncher = (Resolve-Path -LiteralPath $LauncherPath).Path

New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
$Manifest = [ordered]@{
  name = $HostName
  description = "Glotterfly native token broker prototype host (synthetic only)"
  path = $ResolvedLauncher
  type = "stdio"
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$Manifest | ConvertTo-Json | Set-Content -LiteralPath $ManifestPath -Encoding utf8
New-Item -Path $RegistryKey -Force | Out-Null
Set-Item -Path $RegistryKey -Value $ManifestPath
Write-Output "Registered $HostName for extension $ExtensionId"
Write-Output "Manifest: $ManifestPath"
Write-Output "Remove with: .\register-windows.ps1 -Unregister"
