[CmdletBinding()]
param([string]$Component, [switch]$PackagesOnly, [string]$Since = 'HEAD')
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
if ($Component -eq 'changed') {
    if ($PackagesOnly -or !(Test-Path -LiteralPath "$PSScriptRoot/Get-Affected.ps1")) {
        throw 'Changed component selection requires the development checkout.'
    }
    $target = @(& "$PSScriptRoot/Get-Affected.ps1" -Since $Since)
    if (!$target.Count) { Write-Output 'No affected components.'; return }
} else {
    $target = if ($Component -eq 'all') { @('platform') + $ids } else { @($Component.ToLowerInvariant()) }
}
foreach ($id in $target) {
    if ($id -ne 'platform' -and $ids -notcontains $id) { throw "Unknown component $id." }
    if (!$PackagesOnly -and (Test-Path -LiteralPath "$PSScriptRoot/Build.ps1")) { & "$PSScriptRoot/Build.ps1" -Component $id }
    PackagePath $id | Out-Null
}
if ($target -contains 'platform') { UpdatePlatform }
StartHomeHubSupervisor
foreach ($id in $target) {
    if ($id -ne 'platform') { InvokeHomeHub 'update' @($id, (PackagePath $id)) }
}
