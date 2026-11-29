[CmdletBinding()]
param([switch]$NoBrowser, [switch]$Stop, [switch]$Managed)

$ErrorActionPreference = 'Stop'
$url = 'http://127.0.0.1:38735/'
$data = Join-Path $env:LOCALAPPDATA 'SwitcherLocal'
$mutex = [Threading.Mutex]::new($false, 'Local\SwitcherLocalLaunch')
$locked = $false
$process = $null
$paused = Join-Path $data 'paused'

function Test-Switcher {
    try { (Invoke-RestMethod -Uri "${url}health" -TimeoutSec 1).service -eq 'switcher-local' }
    catch { $false }
}

try {
    try { $locked = $mutex.WaitOne(15000) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'A Switcher launch is already in progress.' }
    if ($Stop) {
        New-Item -ItemType Directory -Force -Path $data | Out-Null
        Set-Content -LiteralPath $paused -Value 'manual' -Encoding Ascii
        $pidFile = Join-Path $data 'engine.pid'
        if (!(Test-Path -LiteralPath $pidFile -PathType Leaf)) { return }
        $engine = Get-Content -LiteralPath $pidFile -Raw
        if ($engine -notmatch '^\d+$' -or !(Get-Process -Id ([int]$engine) -ErrorAction SilentlyContinue)) { return }
        Set-Content -LiteralPath (Join-Path $data 'stop') -Value $engine -Encoding Ascii
        for ($attempt = 0; $attempt -lt 112; $attempt++) {
            if (!(Test-Path -LiteralPath $pidFile)) { return }
            Start-Sleep -Milliseconds 250
        }
        throw 'Switcher did not stop within the waiting period.'
    }
    if (Test-Path -LiteralPath $paused) {
        if ($Managed) { return }
        Remove-Item -LiteralPath $paused
    }
    if (!(Test-Switcher)) {
        $python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
        if (!(Test-Path -LiteralPath $python -PathType Leaf)) { throw 'Run Install.cmd first.' }
        if (!(Test-Path -LiteralPath "$PSScriptRoot/build/web/index.html" -PathType Leaf)) {
            & "$PSScriptRoot/../../scripts/Build-DeviceWeb.ps1" switcher "$PSScriptRoot/build/web"
        }
        $start = New-Object Diagnostics.ProcessStartInfo
        $start.FileName = $python
        $start.WorkingDirectory = $PSScriptRoot
        $start.Arguments = 'run.py'
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $process = [Diagnostics.Process]::Start($start)
        for ($attempt = 0; $attempt -lt 25 -and !$process.HasExited; $attempt++) {
            if (Test-Switcher) { break }
            Start-Sleep -Milliseconds 200
        }
        if (!(Test-Switcher)) { throw "Switcher did not start. Check $data\service.log and port 38735." }
    }
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    if ($process) { $process.Dispose() }
}
if (!$NoBrowser) { Start-Process $url }
