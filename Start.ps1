[CmdletBinding()]
param(
    [switch]$NoBrowser,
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
if ($null -eq (Test-ServiceJson $go2rtcUrl)) {
    $exe = Join-Path $Go2RtcDirectory 'go2rtc.exe'
    $config = Join-Path $Go2RtcDirectory 'go2rtc.yaml'
    if (!(Test-Path -LiteralPath $exe -PathType Leaf) -or !(Test-Path -LiteralPath $config -PathType Leaf)) {
        throw "go2rtc.exe and go2rtc.yaml are required in $Go2RtcDirectory."
    }
    $localConfig = Join-Path $PSScriptRoot 'go2rtc.local.yaml'
    $arguments = @('-c', 'go2rtc.yaml', '-c', ('"{0}"' -f $localConfig))
    $go2rtc = Start-Process -FilePath $exe -WorkingDirectory $Go2RtcDirectory -ArgumentList $arguments -WindowStyle Hidden -PassThru
    Wait-Service { $null -ne (Test-ServiceJson $go2rtcUrl) } $go2rtc 'go2rtc'
}

if ((Test-ServiceJson "$hubUrl/health").service -ne 'camera-hub') {
    if (!$env:CAMERA_GO2RTC_CONFIG) { $env:CAMERA_GO2RTC_CONFIG = Join-Path $Go2RtcDirectory 'go2rtc.yaml' }
    $node = Get-Command node.exe -ErrorAction Stop
    $serverPath = Join-Path $PSScriptRoot 'server.mjs'
    $hub = Start-Process -FilePath $node.Source -WorkingDirectory $PSScriptRoot -ArgumentList ('"{0}"' -f $serverPath) -WindowStyle Hidden -PassThru
    Wait-Service { (Test-ServiceJson "$hubUrl/health").service -eq 'camera-hub' } $hub 'Camera Hub'
}

Write-Output "$hubUrl/"
if (!$NoBrowser) { Start-Process "$hubUrl/" }
