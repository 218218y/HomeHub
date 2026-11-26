[CmdletBinding()]
param([string]$Component, [switch]$PackagesOnly)
. "$PSScriptRoot/Common.ps1"
$ids = @('hub','camera','dreame','climate','lighting','switcher')
if (!$Component) {
    Write-Host 'Choose: all, hub, camera, dreame, climate, lighting, switcher, platform'
    $Component = Read-Host 'Component'
}
if ($Component -eq 'platform') {
    if (!$PackagesOnly -and (Test-Path -LiteralPath "$PSScriptRoot/Build.ps1")) { & "$PSScriptRoot/Build.ps1" -Component platform }
    UpdatePlatform
    return
}
$target = if ($Component -eq 'all') { $ids } else { @($Component.ToLowerInvariant()) }
foreach ($id in $target) {
    if ($ids -notcontains $id) { throw "Unknown component $id." }
    if (!$PackagesOnly -and (Test-Path -LiteralPath "$PSScriptRoot/Build.ps1")) { & "$PSScriptRoot/Build.ps1" -Component $id }
    PackagePath $id | Out-Null
}
StartHomeHubSupervisor
foreach ($id in $target) { InvokeHomeHub 'update' @($id, (PackagePath $id)) }
