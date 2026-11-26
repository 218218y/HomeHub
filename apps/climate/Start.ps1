[CmdletBinding()]
param([switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
$url = 'http://127.0.0.1:38733/'

function Test-Climate {
    try {
        Invoke-WebRequest -Uri $url -UseBasicParsing -SessionVariable climateSession -TimeoutSec 1 | Out-Null
        $health = Invoke-RestMethod -Uri "${url}api/health" -WebSession $climateSession -TimeoutSec 1
        return $health.running -eq $true -and $health.timezone -eq 'Asia/Jerusalem' -and $null -ne $health.online
    } catch { return $false }
}

$mutex = [Threading.Mutex]::new($false, 'Local\TadiranClimateLaunch')
$locked = $false
$process = $null
try {
    try { $locked = $mutex.WaitOne(12000) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'A climate launch is already in progress.' }
    if (!(Test-Climate)) {
        if (Get-NetTCPConnection -State Listen -LocalPort 38733 -ErrorAction SilentlyContinue) {
            throw 'Port 38733 is already in use while climate health is unavailable.'
        }
        $exe = Join-Path $PSScriptRoot 'dist\release\TadiranClimate\TadiranClimate.exe'
        if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Build the portable climate release first.' }
        $start = New-Object Diagnostics.ProcessStartInfo
        $start.FileName = $exe
        $start.WorkingDirectory = Split-Path -Parent $exe
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $process = [Diagnostics.Process]::Start($start)
        for ($attempt = 0; $attempt -lt 25 -and !$process.HasExited; $attempt++) {
            if (Test-Climate) { break }
            Start-Sleep -Milliseconds 200
        }
        if (!(Test-Climate)) { throw 'Climate service did not become ready on port 38733.' }
    }
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    if ($process) { $process.Dispose() }
}
if (!$NoBrowser) { Start-Process $url }
