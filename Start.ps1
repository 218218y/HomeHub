[CmdletBinding()]
param(
    [switch]$NoBrowser,
    [switch]$Watch,
    [switch]$Managed,
    [string]$Go2RtcDirectory = 'C:\go2rtc_win64'
)

$ErrorActionPreference = 'Stop'
$hubPort = if ($env:CAMERA_HUB_PORT) { [int]$env:CAMERA_HUB_PORT } else { 38732 }
$hubUrl = "http://127.0.0.1:$hubPort"
$go2rtcUrl = 'http://127.0.0.1:38736'
$logDirectory = Join-Path $env:LOCALAPPDATA 'CameraHub'
$logPath = Join-Path $logDirectory 'startup.log'

function Write-StartupFailure([string]$Name, [string]$Reason) {
    $line = '{0} {1}: {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Name, $Reason
    Write-Warning $line
    try {
        New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
        $log = Get-Item -LiteralPath $logPath -ErrorAction SilentlyContinue
        if ($log -and $log.Length -ge 131072) {
            Move-Item -LiteralPath $logPath -Destination "$logPath.previous" -Force
        }
        Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
    } catch { Write-Warning 'Could not write the startup log.' }
}

function Test-ServiceJson([string]$Url) {
    try { return Invoke-RestMethod -Uri $Url -TimeoutSec 1 -ErrorAction Stop }
    catch { return $null }
}

function Start-WithoutConsole([string]$File, [string]$Directory, [string]$Arguments) {
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $File
    $start.WorkingDirectory = $Directory
    $start.Arguments = $Arguments
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    return [Diagnostics.Process]::Start($start)
}

function Wait-Service([scriptblock]$Check, [Diagnostics.Process]$Process, [string]$Name) {
    try {
        for ($attempt = 0; $attempt -lt 24; $attempt++) {
            if (& $Check) { return }
            if ($Process.HasExited) { throw "$Name exited with code $($Process.ExitCode)." }
            Start-Sleep -Milliseconds 250
        }
        throw "$Name did not become ready on its local port."
    } finally { $Process.Dispose() }
}

function Assert-AvailablePort([int]$Port) {
    $socket = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, $Port)
    try {
        $socket.ExclusiveAddressUse = $true
        $socket.Start()
    } catch { throw "TCP $Port on 127.0.0.1 is unavailable. Check for an existing listener or a Windows port exclusion." }
    finally { $socket.Stop() }
}

function Test-Go2Rtc {
    $info = Test-ServiceJson "$go2rtcUrl/api"
    return $info.version -match '^v?\d+(\.\d+){1,3}([-+][\w.]+)?$'
}

function Start-Go2Rtc {
    if (Test-Go2Rtc) { return }
    foreach ($port in 38736, 8554, 8555) { Assert-AvailablePort $port }
    $exe = Join-Path $Go2RtcDirectory 'go2rtc.exe'
    $config = Join-Path $Go2RtcDirectory 'go2rtc.yaml'
    if (!(Test-Path -LiteralPath $exe -PathType Leaf) -or !(Test-Path -LiteralPath $config -PathType Leaf)) {
        throw "go2rtc.exe and go2rtc.yaml are required in $Go2RtcDirectory."
    }
    $local = Join-Path $PSScriptRoot 'go2rtc.local.yaml'
    $process = Start-WithoutConsole $exe $Go2RtcDirectory ('-c go2rtc.yaml -c "{0}"' -f $local)
    Wait-Service { Test-Go2Rtc } $process 'go2rtc'
}

function Test-Hub { (Test-ServiceJson "$hubUrl/health/live").service -eq 'camera-hub' }

function Start-Hub {
    if (Test-Hub) { return }
    Assert-AvailablePort $hubPort
    if (!$env:CAMERA_GO2RTC_CONFIG) { $env:CAMERA_GO2RTC_CONFIG = Join-Path $Go2RtcDirectory 'go2rtc.yaml' }
    $node = Get-Command node.exe -ErrorAction Stop
    $process = Start-WithoutConsole $node.Source $PSScriptRoot ('"{0}"' -f (Join-Path $PSScriptRoot 'server.mjs'))
    Wait-Service { Test-Hub } $process 'Camera Hub'
}

function Start-HomeApps {
    $lock = New-Object Threading.Mutex($false, "Local\CameraHubStart-$hubPort")
    $owned = $false
    $success = $true
    try {
        try { $owned = $lock.WaitOne(30000) }
        catch [Threading.AbandonedMutexException] { $owned = $true }
        if (!$owned) { throw 'Another Home Hub launch is still in progress.' }
        try { Start-Hub }
        catch { $success = $false; Write-StartupFailure 'Camera Hub' $_.Exception.Message }
        try { Start-Go2Rtc }
        catch { $success = $false; Write-StartupFailure 'go2rtc' $_.Exception.Message }

        $dreame = Join-Path $env:LOCALAPPDATA 'Programs\DreameWebControl\start.ps1'
        if (Test-Path -LiteralPath $dreame -PathType Leaf) {
            try { & $dreame -Background -NoBrowser | Out-Null }
            catch { $success = $false; Write-StartupFailure 'Dreame' $_.Exception.Message }
        }
        foreach ($app in 'climate', 'lighting', 'switcher') {
            $launcher = Join-Path (Split-Path -Parent $PSScriptRoot) "$app\Start.ps1"
            if (Test-Path -LiteralPath $launcher -PathType Leaf) {
                try { & $launcher -NoBrowser | Out-Null }
                catch { $success = $false; Write-StartupFailure $app $_.Exception.Message }
            }
        }
        return $success
    } finally {
        if ($owned) { $lock.ReleaseMutex() }
        $lock.Dispose()
    }
}

$ready = Start-HomeApps
if (!$NoBrowser -and (Test-Hub)) { Start-Process "$hubUrl/" }
if ($Watch) {
    $monitor = New-Object Threading.Mutex($false, "Local\CameraHubWatch-$hubPort")
    $owned = $false
    try {
        try { $owned = $monitor.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $owned = $true }
        if (!$owned) { return }
        while ($true) {
            Start-Sleep -Seconds 60
            Start-HomeApps | Out-Null
        }
    } finally {
        if ($owned) { $monitor.ReleaseMutex() }
        $monitor.Dispose()
    }
}
if ($Managed -and !$ready) { exit 1 }
Write-Output "$hubUrl/"
