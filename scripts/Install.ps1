[CmdletBinding()]
param([string]$Component = 'all', [switch]$AutoStart, [switch]$PackagesOnly, [switch]$RefreshPlatform,
      [switch]$ConfigureSwitcherNetwork)
. "$PSScriptRoot/Common.ps1"
$ids = @((ReadHomeHubRegistry).apps.PSObject.Properties.Name)
$target = if ($Component -eq 'all') { $ids }
    elseif ($Component -ne 'platform') { @($Component.ToLowerInvariant().Split(',')) }
foreach ($id in $target) { if ($ids -notcontains $id) { throw "Unknown component $id." } }
if (!$PackagesOnly -and (Test-Path -LiteralPath "$PSScriptRoot/Build.ps1")) {
    foreach ($id in @('platform') + @($target)) {
        if (!(Test-Path -LiteralPath "$RootDirectory/artifacts/$id.latest") -and
            !($id -eq 'platform' -and (Test-Path -LiteralPath $Node))) {
            & "$PSScriptRoot/Build.ps1" -Component $id
        }
    }
}
$lock = OpenHomeHubArtifacts
try {
    WithPlatformLock {
    foreach ($id in $target) { PackagePath $id | Out-Null }
    InstallPlatform
    if ($ConfigureSwitcherNetwork -and $target -contains 'switcher') {
        EnableHomeHubSwitcherNetwork (PackagePath 'switcher')
    }
    if ($RefreshPlatform) { UpdatePlatform }
    if ($Component -eq 'platform') { return }
    StartHomeHubSupervisor
    $failed = @()
    foreach ($id in $target) {
        try { InvokeHomeHub 'install' @($id, (PackagePath $id)) }
        catch { Write-Warning "$id installation failed. $($_.Exception.Message)"; $failed += $id }
    }
    if ($failed.Count) { throw ("Installation incomplete for " + ($failed -join ', ')) }
    if ($target -contains 'hub') { InstallHomeHubShortcut; InstallHomeHubRemoteDesktop }
    if ($AutoStart) { EnableHomeHubStartup }
    }
} finally { if ($lock) { $lock.Dispose() } }
