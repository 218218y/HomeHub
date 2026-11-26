[CmdletBinding()]
param(
    [switch]$NoBrowser,
    [switch]$Watch,
    [string]$Go2RtcDirectory = 'C:\go2rtc_win64'
)

$ErrorActionPreference = 'Stop'
$hubPort = if ($env:CAMERA_HUB_PORT) { [int]$env:CAMERA_HUB_PORT } else { 38732 }
$hubUrl = "http://127.0.0.1:$hubPort"

function Test-ServiceJson([string]$Url) {
    try { return Invoke-RestMethod -Uri $Url -TimeoutSec 2 -ErrorAction Stop }
    catch { return $null }
}

function Wait-Service([scriptblock]$Check, [Diagnostics.Process]$Process, [string]$Name) {
    for ($attempt = 0; $attempt -lt 25; $attempt++) {
        if (& $Check) { return }
        if ($Process.HasExited) { break }
        Start-Sleep -Milliseconds 200
    }
    throw "$Name did not start. Check its installation and listening port."
}

$go2rtcUrl = 'http://127.0.0.1:1984/api/streams'
function Test-Go2Rtc {
    $info = Test-ServiceJson 'http://127.0.0.1:1984/api'
    return ($info.version -match '^v?\d+(\.\d+){1,3}([-+][\w.]+)?$' -and $null -ne (Test-ServiceJson $go2rtcUrl))
}

function Assert-AvailablePort([int]$Port) {
    if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
        throw "Port $Port is in use by a service that did not pass the expected health check."
    }
}

function Start-CameraServices {
    $lock = New-Object Threading.Mutex($false, 'Local\CameraHubStart')
    $acquired = $false
    try {
        try { $acquired = $lock.WaitOne(15000) }
        catch [Threading.AbandonedMutexException] { $acquired = $true }
        if (!$acquired) { throw 'Another Camera Hub launch is in progress.' }
        if (!(Test-Go2Rtc)) {
            Assert-AvailablePort 1984
            $exe = Join-Path $Go2RtcDirectory 'go2rtc.exe'
            $config = Join-Path $Go2RtcDirectory 'go2rtc.yaml'
            if (!(Test-Path -LiteralPath $exe -PathType Leaf) -or !(Test-Path -LiteralPath $config -PathType Leaf)) {
                throw "go2rtc.exe and go2rtc.yaml are required in $Go2RtcDirectory."
            }
            $localConfig = Join-Path $PSScriptRoot 'go2rtc.local.yaml'
            $arguments = @('-c', 'go2rtc.yaml', '-c', ('"{0}"' -f $localConfig))
            $go2rtc = Start-Process -FilePath $exe -WorkingDirectory $Go2RtcDirectory -ArgumentList $arguments -WindowStyle Hidden -PassThru
            Wait-Service { Test-Go2Rtc } $go2rtc 'go2rtc'
        }
        if ((Test-ServiceJson "$hubUrl/health").service -ne 'camera-hub') {
            Assert-AvailablePort $hubPort
            if (!$env:CAMERA_GO2RTC_CONFIG) { $env:CAMERA_GO2RTC_CONFIG = Join-Path $Go2RtcDirectory 'go2rtc.yaml' }
            $node = Get-Command node.exe -ErrorAction Stop
            $serverPath = Join-Path $PSScriptRoot 'server.mjs'
            $hub = Start-Process -FilePath $node.Source -WorkingDirectory $PSScriptRoot -ArgumentList ('"{0}"' -f $serverPath) -WindowStyle Hidden -PassThru
            Wait-Service { (Test-ServiceJson "$hubUrl/health").service -eq 'camera-hub' } $hub 'Camera Hub'
        }
    } finally {
        if ($acquired) { $lock.ReleaseMutex() }
        $lock.Dispose()
    }
}

Start-CameraServices
foreach ($app in 'climate', 'lighting', 'switcher') {
    $launcher = Join-Path (Split-Path -Parent $PSScriptRoot) "$app\Start.ps1"
    if (Test-Path -LiteralPath $launcher -PathType Leaf) {
        try { & $launcher -NoBrowser }
        catch { Write-Warning "$app could not start. $($_.Exception.Message)" }
    }
}
Write-Output "$hubUrl/"
if (!$NoBrowser) { Start-Process "$hubUrl/" }
if ($Watch) {
    $monitor = New-Object Threading.Mutex($false, "Local\CameraHubWatch-$hubPort")
    $ownsMonitor = $false
    try {
        try { $ownsMonitor = $monitor.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $ownsMonitor = $true }
        if (!$ownsMonitor) { return }
        while ($true) {
            Start-Sleep -Seconds 12
            $health = Test-ServiceJson "$hubUrl/health"
            if ($health.service -eq 'camera-hub' -and $health.go2rtc.available) { continue }
            try { Start-CameraServices }
            catch { Write-Warning 'Camera Hub could not recover yet. The next health check will try again.' }
        }
    } finally {
        if ($ownsMonitor) { $monitor.ReleaseMutex() }
        $monitor.Dispose()
    }
}
