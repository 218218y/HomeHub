[CmdletBinding()]
param([ValidateSet('camera','lighting','switcher','aircare')][string]$Component, [Parameter(Mandatory)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/WorkspaceWebAccess.ps1"
$homeHubWebAccess = Open-HomeHubWebAccess (Split-Path -Parent $PSScriptRoot)
try {
$root = Split-Path -Parent $PSScriptRoot
if (!(Test-Path -LiteralPath "$root/node_modules/vite/package.json")) {
    & npm.cmd --prefix $root ci --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'Could not restore the pinned frontend tools.' }
}
& node.exe "$root/node_modules/typescript/bin/tsc" --project "$root/apps/$Component/web/tsconfig.json"
if ($LASTEXITCODE) { throw "$Component TypeScript check failed." }
& node.exe "$PSScriptRoot/build-device-web.mjs" $Component $OutputDirectory
if ($LASTEXITCODE) { throw "$Component frontend build failed." }
} finally {
    if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() }
}
