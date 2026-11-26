[CmdletBinding()]
param([switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$release = Join-Path $project 'dist\release'
$stageName = '.update-' + [guid]::NewGuid().ToString('N')
$stage = Join-Path $release $stageName
$candidate = Join-Path $stage 'TadiranClimate'
$current = Join-Path $release 'TadiranClimate'
$previous = Join-Path $release 'TadiranClimate.previous'
$retired = Join-Path $stage 'retired'
$rejected = Join-Path $stage 'rejected'
$exe = Join-Path $current 'TadiranClimate.exe'
$launcher = Join-Path $project 'Start.ps1'
$url = 'http://127.0.0.1:38733/'

function Assert-ReleaseDirectory([string]$path) {
    $full = [IO.Path]::GetFullPath($path)
    if (!$full.StartsWith($project + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "Unexpected release path: $path"
    }
    while ($full -ne $project) {
        if (Test-Path -LiteralPath $full) {
            $item = Get-Item -LiteralPath $full -Force
            if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Unexpected release directory: $full"
            }
        }
        $full = Split-Path -Parent $full
    }
}

function Stop-PortableClimate([switch]$Rollback) {
    $instances = @(Get-CimInstance Win32_Process -Filter "Name='TadiranClimate.exe'" |
        Where-Object ExecutablePath -eq $exe)
    $portable = @($instances | Where-Object { $_.CommandLine -and $_.CommandLine.Trim().Trim('"') -eq $exe })
    if ($instances.Count -ne $portable.Count) { throw 'A custom launch is using the portable release.' }
    $owners = @(Get-NetTCPConnection -State Listen -LocalPort 38733 -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique)
    if (!$Rollback -and ($owners | Where-Object { $_ -notin $portable.ProcessId })) {
        throw 'Port 38733 belongs to a different installation.'
    }
    foreach ($instance in $portable) {
        $process = Get-Process -Id $instance.ProcessId -ErrorAction SilentlyContinue
        if (!$process) { continue }
        try {
            Stop-Process -InputObject $process
            if (!$process.WaitForExit(10000)) { throw 'The portable climate process did not stop.' }
        } finally { $process.Dispose() }
    }
    return [bool]$portable.Count
}

Assert-ReleaseDirectory $stage
Write-Host 'Building the update while the current release runs...'
& (Join-Path $PSScriptRoot 'build.ps1') -StageName $stageName
$candidateExe = Join-Path $candidate 'TadiranClimate.exe'
$candidatePage = Join-Path $candidate '_internal\dist\web\index.html'
foreach ($file in $candidateExe, $candidatePage) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "The new release is incomplete: $file" }
}
$expectedHtml = Get-Content -LiteralPath $candidatePage -Raw -Encoding UTF8

# Home Hub uses the same launcher and mutex when checking the portable app.
$lock = [Threading.Mutex]::new($false, 'Local\TadiranClimateLaunch')
$held = $false
try {
    try { $held = $lock.WaitOne(15000) }
    catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Another climate launch is already in progress.' }
    foreach ($directory in $candidate, $current, $previous, $retired, $rejected) {
        Assert-ReleaseDirectory $directory
    }

    $wasRunning = Stop-PortableClimate
    $savedCurrent = $false
    $activated = $false
    try {
        if (Test-Path -LiteralPath $previous) { Move-Item -LiteralPath $previous -Destination $retired }
        if (Test-Path -LiteralPath $current) {
            Move-Item -LiteralPath $current -Destination $previous
            $savedCurrent = $true
        }
        Move-Item -LiteralPath $candidate -Destination $current
        $activated = $true
        & $launcher -NoBrowser
        $html = (Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5).Content
        if ($html -cne $expectedHtml) { throw 'The running climate app did not serve the updated page.' }
    } catch {
        $failure = $_
        if ($activated) {
            $null = Stop-PortableClimate -Rollback
            Move-Item -LiteralPath $current -Destination $rejected
        }
        if ($savedCurrent) { Move-Item -LiteralPath $previous -Destination $current }
        if (Test-Path -LiteralPath $retired) { Move-Item -LiteralPath $retired -Destination $previous }
        if ($wasRunning) { & $launcher -NoBrowser }
        throw $failure
    }
} finally {
    if ($held) { $lock.ReleaseMutex() }
    $lock.Dispose()
}

Assert-ReleaseDirectory $stage
Remove-Item -LiteralPath (Resolve-Path -LiteralPath $stage).Path -Recurse -Force
Write-Host 'Portable climate update completed.'
if (!$NoBrowser) { Start-Process $url }
