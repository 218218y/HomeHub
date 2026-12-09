[CmdletBinding()]
param([ValidateSet('camera','lighting','switcher','aircare')][string]$Component, [Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/WorkspaceWebAccess.ps1"
$homeHubWebAccess = Open-HomeHubWebAccess (Split-Path -Parent $PSScriptRoot)
try {
$root = Split-Path -Parent $PSScriptRoot
. "$PSScriptRoot/Build-Dependencies.ps1"
Restore-HomeHubNpm $root
& node.exe "$root/node_modules/typescript/bin/tsc" --project "$root/apps/$Component/web/tsconfig.json"
if ($LASTEXITCODE) { throw "$Component TypeScript check failed." }
if ($Component -eq 'camera') {
    & node.exe "$root/node_modules/typescript/bin/tsc" --project "$root/apps/camera/web/tsconfig.media.json"
    if ($LASTEXITCODE) { throw 'Camera media strict type check failed.' }
}
& node.exe "$PSScriptRoot/build-device-web.mjs" $Component $OutputDirectory
if ($LASTEXITCODE) { throw "$Component frontend build failed." }
} finally {
    if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() }
}
