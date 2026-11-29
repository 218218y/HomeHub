[CmdletBinding()]
param([switch]$NoBrowser, [switch]$Watch)

$ErrorActionPreference = 'Stop'
$url = 'http://127.0.0.1:38734/'

function Test-Lighting {
    try {
        return (Invoke-RestMethod -Uri "${url}health" -TimeoutSec 1).service -eq 'lighting-diagnostics'
    } catch { return $false }
}

$mutex = New-Object Threading.Mutex($false, 'Local\YeelightDiagnosticsStart')
$acquired = $false
$process = $null
try {
    try { $acquired = $mutex.WaitOne(10000) }
    catch [Threading.AbandonedMutexException] { $acquired = $true }
    if (!$acquired) { throw 'Another Yeelight launch is in progress.' }
    if (!(Test-Lighting)) {
        if (Get-NetTCPConnection -State Listen -LocalPort 38734 -ErrorAction SilentlyContinue) {
            throw 'Port 38734 is already in use while lighting health is unavailable.'
        }
        $exe = Join-Path $PSScriptRoot 'dist\portable\HomeLighting\HomeLighting.exe'
        $python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
        $data = Join-Path $env:LOCALAPPDATA 'YeelightDiagnostics'
        New-Item -ItemType Directory -Force -Path $data | Out-Null
        $entry = Join-Path $PSScriptRoot 'run.py'
        $start = New-Object Diagnostics.ProcessStartInfo
        $start.WorkingDirectory = $PSScriptRoot
        if (Test-Path -LiteralPath $exe -PathType Leaf) {
            $start.FileName = $exe
            $start.Arguments = '--background'
        } else {
            if (!(Test-Path -LiteralPath $python -PathType Leaf)) { throw 'Build the lighting release or create the Python environment first.' }
            if (!(Test-Path -LiteralPath "$PSScriptRoot/build/web/index.html" -PathType Leaf)) {
                & "$PSScriptRoot/../../scripts/Build-DeviceWeb.ps1" lighting "$PSScriptRoot/build/web"
            }
            $start.FileName = $python
            $start.Arguments = '"{0}" --background' -f $entry
        }
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $process = [Diagnostics.Process]::Start($start)
        $ready = $false
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            if (Test-Lighting) { $ready = $true; break }
            if ($process.HasExited) { break }
            Start-Sleep -Milliseconds 200
        }
        if (!$ready) { throw "Lighting diagnostic did not start. Check $data\startup.log." }
    }
} finally {
    if ($acquired) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    if ($process) { $process.Dispose() }
}

if (!$NoBrowser) { Start-Process $url }

if ($Watch) {
    $watchLock = New-Object Threading.Mutex($false, 'Local\YeelightLightingWatch')
    $ownsWatch = $false
    try {
        try { $ownsWatch = $watchLock.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $ownsWatch = $true }
        if (!$ownsWatch) { return }
        while ($true) {
            Start-Sleep -Seconds 12
            if (!(Test-Lighting)) {
                try { & $PSCommandPath -NoBrowser }
                catch { Write-Warning "Lighting could not restart. $($_.Exception.Message)" }
            }
        }
    } finally {
        if ($ownsWatch) { $watchLock.ReleaseMutex() }
        $watchLock.Dispose()
    }
}
