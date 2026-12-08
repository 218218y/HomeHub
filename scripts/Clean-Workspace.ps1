[CmdletBinding()]
param([switch]$Apply, [switch]$BuildCache, [ValidateRange(0, 8760)][int]$StaleHours = 24)

. "$PSScriptRoot/Common.ps1"
. "$PSScriptRoot/WorkspaceStorage.ps1"

$registry = Get-Content -LiteralPath "$RootDirectory/config/apps.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$cutoff = [DateTime]::UtcNow.AddHours(-$StaleHours)
$lock = OpenHomeHubArtifacts -Write
try {
    foreach ($id in @('platform') + @($registry.apps.PSObject.Properties.Name)) {
        Clear-ComponentArtifacts $id -Apply:$Apply
    }
    Clear-DistributionArtifacts -Apply:$Apply
    Clear-WorkspaceBuildStages '^\.(?:build-[a-z]+-[a-f0-9]{32}|distribution-[a-f0-9]{8})$' $cutoff -Apply:$Apply
} finally { if ($lock) { $lock.Dispose() } }
Clear-WorkspaceTestArtifacts $cutoff -Apply:$Apply

if ($BuildCache) {
    . "$PSScriptRoot/WorkspaceWebAccess.ps1"
    $homeHubWebAccess = Open-HomeHubWebAccess $RootDirectory
    try {
        $cache = Get-Item -LiteralPath "$RootDirectory/artifacts/build-cache/dreame" -Force -ErrorAction SilentlyContinue
        if ($cache) { Remove-WorkspaceEntry $cache -Apply:$Apply }
    } finally { if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() } }
}
