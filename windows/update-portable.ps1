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

$data = Join-Path $env:LOCALAPPDATA 'TadiranSmartClimate'
New-Item -ItemType Directory -Force -Path $data | Out-Null
$log = Join-Path $data ($stageName.Substring(1) + '.log')
Start-Transcript -LiteralPath $log | Out-Null
try {
    Assert-ReleaseDirectory $stage
    Write-Host 'Building the update while the current release runs...'
    & (Join-Path $PSScriptRoot 'build.ps1') -StageName $stageName
    $candidateExe = Join-Path $candidate 'TadiranClimate.exe'
    $candidatePage = Join-Path $candidate '_internal\dist\web\index.html'
    foreach ($file in $candidateExe, $candidatePage) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "The new release is incomplete: $file" }
    }
    $expectedVersion = (Get-Content -LiteralPath (Join-Path $candidate 'release-version.txt') -Raw -Encoding ASCII).Trim()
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

        $database = Join-Path $data 'climate.sqlite3'
        if (Test-Path -LiteralPath $database -PathType Leaf) {
            $backup = Join-Path (Split-Path -Parent $database) ("backups\" + $stageName.Substring(1) + '.sqlite3')
            & $candidateExe --backup-to $backup
            if ($LASTEXITCODE) { throw 'The climate database backup failed.' }
            Write-Host "Database backup: $backup"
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
            $page = Invoke-WebRequest -Uri $url -UseBasicParsing -SessionVariable climateSession -TimeoutSec 5
            $health = Invoke-RestMethod -Uri ($url + 'api/health') -WebSession $climateSession -TimeoutSec 5
            $owners = @(Get-NetTCPConnection -State Listen -LocalPort 38733 | Select-Object -ExpandProperty OwningProcess -Unique)
            if (!$health.running -or $health.version -ne $expectedVersion -or $page.Content -cne $expectedHtml -or
                $owners.Count -ne 1 -or (Get-Process -Id $owners[0]).Path -ine $exe) {
                throw 'The new portable climate release did not pass its health check.'
            }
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
} finally {
    Stop-Transcript | Out-Null
}
if (!$NoBrowser) { Start-Process $url }
