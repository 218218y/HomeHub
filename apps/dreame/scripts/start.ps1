param(
    [switch] $Background, [switch] $NoBrowser, [switch] $Supervised,
    [ValidateRange(2,600)][int] $SupervisorRetrySeconds = 120
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$engine = Join-Path $PSScriptRoot 'DreameBridge.exe'
$web = Join-Path $PSScriptRoot 'dist'
if (-not (Test-Path -LiteralPath $engine)) {
    $engine = Join-Path $root 'target\release\DreameBridge.exe'
    $web = Join-Path $root 'dist'
}
if (-not (Test-Path -LiteralPath $engine)) { throw 'DreameBridge.exe is missing. Run scripts\build.ps1 or use the Windows package.' }
if (-not (Test-Path -LiteralPath (Join-Path $web 'index.html') -PathType Leaf)) { throw 'The web files are missing.' }
$manifest = Join-Path $web 'version.json'
$expectedVersion = if (Test-Path -LiteralPath $manifest -PathType Leaf) {
    (Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json).version
}
$port = if ($env:DREAME_PORT) { [int]$env:DREAME_PORT } else { 38731 }
if ($port -lt 1 -or $port -gt 65535) { throw 'Invalid DREAME_PORT.' }
$url = "http://127.0.0.1:$port/"
function Get-BridgeHealth {
    try {
        $health = Invoke-RestMethod -Uri ($url + 'health') -TimeoutSec 2
        if ($health.service -eq 'dreame-bridge' -and $health.apiVersion -eq 1) { return $health }
    } catch { return $null }
}
function Get-HealthyProcess {
    $health = Get-BridgeHealth
    if (!$health) { return $null }
    if ($expectedVersion -and $health.version -ne $expectedVersion) {
        throw "Bridge version $($health.version) already serves $url. Expected $expectedVersion."
    }
    $owner = if ($health.processId) { Get-Process -Id $health.processId -ErrorAction SilentlyContinue }
    if (!$owner -or $owner.Path -ne $engine) { throw "Another installation serves $url." }
    $owner
}
function Start-QuietBridge {
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $engine
    $start.WorkingDirectory = Split-Path $engine
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    [Diagnostics.Process]::Start($start)
}
$existing = Get-HealthyProcess
$env:DREAME_WEB_DIR = $web
if ($Supervised) {
    $data = if ($env:DREAME_DATA_DIR) { $env:DREAME_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'DreameWebControl' }
    New-Item -ItemType Directory -Path $data -Force | Out-Null
    $heartbeat = Join-Path $data 'supervisor-heartbeat'
    $owner = $existing
    for ($attempt = 0; $attempt -le 5; $attempt++) {
        if ($attempt -gt 0) { Start-Sleep -Seconds $SupervisorRetrySeconds }
        try {
            if (!$owner) { $owner = Get-HealthyProcess }
            if (!$owner) { $owner = Start-QuietBridge }
            $runTime = [Diagnostics.Stopwatch]::StartNew()
            # Also adopt a healthy process when a shortcut won the launch race.
            while (!$owner.HasExited) {
                [IO.File]::WriteAllText($heartbeat, "$($owner.Id) $([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())")
                if ($owner.WaitForExit(15000)) { break }
            }
            if ($runTime.Elapsed.TotalMinutes -ge 30) { $attempt = 0 }
        } catch {
            Write-Warning "Supervisor attempt failed: $($_.Exception.Message)"
        }
        $owner = $null
    }
    exit 1
}
if (!$existing) {
    if ($Background) {
        $process = Start-QuietBridge
        for ($attempt = 0; $attempt -lt 24; $attempt++) {
            $existing = Get-HealthyProcess
            if ($existing -or $process.HasExited) { break }
            Start-Sleep -Milliseconds 250
        }
        if (!$existing) { $existing = Get-HealthyProcess }
        if (!$existing) { throw "DreameBridge did not start on $url. Run this script without -Background to see the error." }
    } else {
        Write-Host "Open $url after the service starts."
        & $engine
        exit $LASTEXITCODE
    }
}
if (-not $NoBrowser) { Start-Process $url }
