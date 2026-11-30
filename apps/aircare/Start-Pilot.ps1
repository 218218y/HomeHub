[CmdletBinding()]
param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$origin = 'http://127.0.0.1:38738'
function Ready {
    try { (Invoke-RestMethod "$origin/health" -TimeoutSec 2).service -ceq 'aircare' } catch { $false }
}
if (!(Ready)) {
    if (Get-NetTCPConnection -LocalPort 38738 -State Listen -ErrorAction SilentlyContinue) { throw 'Port 38738 is in use.' }
    $python = Join-Path $PSScriptRoot '.venv/Scripts/python.exe'
    if (!(Test-Path -LiteralPath $python -PathType Leaf) -or !(Test-Path -LiteralPath "$PSScriptRoot/build/web/index.html" -PathType Leaf)) {
        & "$PSScriptRoot/Build.ps1" -PrepareWeb
    }
    $log = Join-Path $env:LOCALAPPDATA 'HomeHub-AirCare'
    $null = New-Item -ItemType Directory -Path $log -Force
    $process = Start-Process -FilePath $python -ArgumentList ('"{0}" --pilot' -f (Join-Path $PSScriptRoot 'run.py')) `
        -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardError (Join-Path $log 'startup.log')
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    do {
        if (Ready) { break }
        if ($process.HasExited -or [DateTime]::UtcNow -ge $deadline) { throw "AirCare could not start. Open $log/startup.log." }
        Start-Sleep -Milliseconds 350
    } while ($true)
}
if (!$NoBrowser) { Start-Process $origin }
