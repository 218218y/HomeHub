[CmdletBinding()]
param([switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$release = Join-Path $root 'dist'
$stageName = '.update-' + [guid]::NewGuid().ToString('N')
$stage = Join-Path $release $stageName
$portable = Join-Path $release 'portable'
$candidate = Join-Path $stage 'HomeLighting'
$current = Join-Path $portable 'HomeLighting'
$previous = Join-Path $portable 'HomeLighting.previous'
$exe = Join-Path $current 'HomeLighting.exe'
$entry = Join-Path $root 'run.py'
$python = Join-Path $root '.venv\Scripts\python.exe'
$legacy = '"{0}" "{1}" --background' -f $python, $entry
$launcher = Join-Path $root 'Start.ps1'
$data = Join-Path $env:LOCALAPPDATA 'YeelightDiagnostics'
$url = 'http://127.0.0.1:38734/'

function Assert-Directory([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    if (!$full.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "Unexpected release path: $Path"
    }
    while ($full -ne $root) {
        if (Test-Path -LiteralPath $full) {
            $item = Get-Item -LiteralPath $full -Force
            if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw "Unexpected release directory: $full"
            }
        }
        $full = Split-Path -Parent $full
    }
}

function Stop-PortableLighting {
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort 38734 -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique)
    $running = @(Get-CimInstance Win32_Process -Filter "Name='HomeLighting.exe' OR Name='python.exe'" |
        Where-Object {
            $_.CommandLine -and ($_.CommandLine.Trim() -ieq $legacy -or
                ($_.ExecutablePath -ieq $exe -and $_.CommandLine.Trim() -ieq ('"' + $exe + '" --background')))
        })
    if ($listeners | Where-Object { $_ -notin $running.ProcessId }) {
        throw 'Port 38734 belongs to a different installation.'
    }
    foreach ($instance in $running) {
        $process = Get-Process -Id $instance.ProcessId -ErrorAction SilentlyContinue
        if (!$process) { continue }
        try {
            Stop-Process -InputObject $process
            if (!$process.WaitForExit(10000)) { throw 'The portable lighting process did not stop.' }
        } finally { $process.Dispose() }
    }
    return [bool]$running.Count
}

foreach ($directory in $stage, $portable, $current, $previous) { Assert-Directory $directory }
New-Item -ItemType Directory -Force -Path $data, $portable | Out-Null
$log = Join-Path $data ($stageName.Substring(1) + '.log')
$lock = [Threading.Mutex]::new($false, 'Local\YeelightDiagnosticsStart')
$held = $false
Start-Transcript -LiteralPath $log | Out-Null
try {
    & (Join-Path $PSScriptRoot 'Build.ps1') -StageName $stageName
    $candidateExe = Join-Path $candidate 'HomeLighting.exe'
    $candidatePage = Join-Path $candidate '_internal\web\index.html'
    foreach ($file in $candidateExe, $candidatePage) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "The candidate is missing $file" }
    }
    $version = (Get-Content -LiteralPath (Join-Path $candidate 'release-version.txt') -Raw -Encoding ASCII).Trim()
    $expectedHtml = Get-Content -LiteralPath $candidatePage -Raw -Encoding UTF8
    try { $held = $lock.WaitOne(15000) }
    catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Another lighting launch is already in progress.' }

    $database = Join-Path $data 'lighting.sqlite3'
    if (Test-Path -LiteralPath $database -PathType Leaf) {
        $backup = Join-Path $data ("backups\" + $stageName.Substring(1) + '.sqlite3')
        & $candidateExe --data $database --backup-to $backup
        if ($LASTEXITCODE) { throw 'The lighting database backup failed.' }
        Write-Host "Database backup: $backup"
    }
    $wasRunning = Stop-PortableLighting
    $retired = Join-Path $stage 'retired'
    $rejected = Join-Path $stage 'rejected'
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
        $health = Invoke-RestMethod -Uri ($url + 'health') -TimeoutSec 5
        $html = (Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5).Content
        $owners = @(Get-NetTCPConnection -State Listen -LocalPort 38734 | Select-Object -ExpandProperty OwningProcess -Unique)
        if (!$health.running -or $health.version -ne $version -or $html -cne $expectedHtml -or
            $owners.Count -ne 1 -or (Get-Process -Id $owners[0]).Path -ine $exe) {
            throw 'The new portable lighting release did not pass its health check.'
        }
    } catch {
        $failure = $_
        if ($activated) {
            $null = Stop-PortableLighting
            Move-Item -LiteralPath $current -Destination $rejected
        }
        if ($savedCurrent) { Move-Item -LiteralPath $previous -Destination $current }
        if (Test-Path -LiteralPath $retired) { Move-Item -LiteralPath $retired -Destination $previous }
        if ($wasRunning) { & $launcher -NoBrowser }
        throw $failure
    }
    Assert-Directory $stage
    Remove-Item -LiteralPath (Resolve-Path -LiteralPath $stage).Path -Recurse -Force
    Write-Host 'Portable lighting update completed.'
} finally {
    if ($held) { $lock.ReleaseMutex() }
    $lock.Dispose()
    Stop-Transcript | Out-Null
}
if (!$NoBrowser) { Start-Process $url }
