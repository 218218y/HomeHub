param([switch] $Background, [switch] $NoBrowser, [switch] $Supervised)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$engine = Join-Path $PSScriptRoot 'DreameBridge.exe'
if (-not (Test-Path -LiteralPath $engine)) {
    $engine = Join-Path $root 'target\release\DreameBridge.exe'
}
if (-not (Test-Path -LiteralPath $engine)) { throw 'DreameBridge.exe is missing. Run scripts\build.ps1 or use the Windows package.' }
$port = if ($env:DREAME_PORT) { [int]$env:DREAME_PORT } else { 38731 }
if ($port -lt 1 -or $port -gt 65535) { throw 'Invalid DREAME_PORT.' }
$url = "http://127.0.0.1:$port/"
function Test-Bridge {
    try {
        $health = Invoke-RestMethod -Uri ($url + 'health') -TimeoutSec 2
        return $health.service -eq 'dreame-bridge' -and $health.apiVersion -eq 1
    } catch {
        try {
            $session = Invoke-RestMethod -Uri ($url + 'api/v1/session') -TimeoutSec 2
            return [bool]($session.csrf -and $session.snapshot.connection -and !$session.apiVersion)
        } catch { return $false }
    }
}
if ($Supervised) {
    if (Test-Bridge) { exit 0 }
    $env:DREAME_WEB_DIR = Join-Path (Split-Path $engine) 'dist'
    if (!(Test-Path -LiteralPath $env:DREAME_WEB_DIR)) { $env:DREAME_WEB_DIR = Join-Path $root 'dist' }
    & $engine
    exit 1
}
if (-not (Test-Bridge)) {
    $env:DREAME_WEB_DIR = if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'dist\index.html')) {
        Join-Path $PSScriptRoot 'dist'
    } else { Join-Path $root 'dist' }
    if ($Background) {
        $process = Start-Process -FilePath $engine -WorkingDirectory (Split-Path $engine) -WindowStyle Hidden -PassThru
        for ($attempt = 0; $attempt -lt 12; $attempt++) {
            if ($process.HasExited -or (Test-Bridge)) { break }
            Start-Sleep -Milliseconds 250
        }
        if (-not (Test-Bridge)) { throw "DreameBridge did not start on $url. Run this script without -Background to see the error." }
    } else {
        Write-Host "Open $url after the service starts."
        & $engine
        exit $LASTEXITCODE
    }
}
if (-not $NoBrowser) { Start-Process $url }
