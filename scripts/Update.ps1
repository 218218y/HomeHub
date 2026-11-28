[CmdletBinding()]
param([string]$Component, [switch]$PackagesOnly, [string]$Since = 'HEAD')
. "$PSScriptRoot/Common.ps1"
$ids = @('hub','camera','dreame','climate','lighting','switcher')
if (!$Component) {
    Write-Host 'Choose: all, hub, camera, dreame, climate, lighting, switcher, platform'
    $Component = Read-Host 'Component'
}
$requested = @()
if ($Component -eq 'changed') {
    if ($PackagesOnly -or !(Test-Path -LiteralPath "$PSScriptRoot/Get-Affected.ps1")) {
        throw 'Changed component selection requires the development checkout.'
    }
    $requested = if ($PSBoundParameters.ContainsKey('Since')) { @(& "$PSScriptRoot/Get-Affected.ps1" -Since $Since) }
        else { @(& "$PSScriptRoot/Get-Affected.ps1" -AgainstInstalled) }
} else {
    $requested = if ($Component -eq 'all') { @('platform') + $ids } else { @($Component.ToLowerInvariant()) }
}
if (!$requested.Count) { Write-Output 'No affected components.'; return }
foreach ($id in $requested) {
    if ($id -notin (@('platform') + $ids)) { throw "Unknown component $id." }
}
if (![IO.File]::Exists($PlatformPointer)) { throw 'Install HomeHub before updating it.' }
$results = [ordered]@{}
foreach ($id in $requested) { $results[$id] = 'pending' }
try {
    foreach ($id in $requested) {
        if ($id -ne 'platform' -and !(Test-Path -LiteralPath "$DataRoot/state/$id.json" -PathType Leaf)) {
            $results[$id] = 'notInstalled'
            if ($Component -eq $id) { throw "Install $id before updating it." }
            continue
        }
        if (!$PackagesOnly -and (Test-Path -LiteralPath "$PSScriptRoot/Build.ps1")) {
            Write-Host "[$id] Running tests and building the package"
            try { & "$PSScriptRoot/Build.ps1" -Component $id | Out-Host }
            catch { $results[$id] = 'failed'; throw }
        }
    }
    $lock = OpenHomeHubArtifacts
    try {
        $pending = @($requested | Where-Object { $results[$_] -eq 'pending' })
        $packages = @{}
        foreach ($id in $pending) {
            try {
                $path = PackagePath $id
                if (!(Test-Path -LiteralPath "$path/release.json" -PathType Leaf)) { throw "Missing $id package." }
                $packages[$id] = $path
            } catch { $results[$id] = 'failed'; throw }
        }
        WithPlatformLock {
            foreach ($id in $pending) {
                Write-Host "[$id] Applying and verifying the update"
                try {
                    if ($id -eq 'platform') { $result = UpdatePlatform }
                    else {
                        StartHomeHubSupervisor
                        $result = InvokeHomeHub 'update' @($id, $packages[$id]) | ConvertFrom-Json
                    }
                    $results[$id] = if ($result.unchanged) { 'unchanged' } elseif ($result.restartPending) { 'restartPending' } else { 'updated' }
                } catch { $results[$id] = 'failed'; throw }
            }
        }
    } finally { if ($lock) { $lock.Dispose() } }
} finally {
    $summary = foreach ($id in $requested) {
        @{ id = $id; result = if ($results[$id] -eq 'pending') { 'skipped' } else { $results[$id] } }
    }
    @{ components = @($summary) } | ConvertTo-Json -Depth 3 -Compress
}
