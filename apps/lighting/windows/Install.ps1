[CmdletBinding()]
param([switch]$Uninstall, [switch]$Rollback)

$ErrorActionPreference = 'Stop'
$service = 'HomeLighting'
$principal = [Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run Install.cmd as administrator. HomeLighting.exe runs without installing the Windows service.'
}
$install = Join-Path $env:ProgramFiles $service
$data = Join-Path $env:ProgramData $service
$stateFile = Join-Path $install 'install.json'

function Stop-LightingService {
    $current = Get-Service $service -ErrorAction SilentlyContinue
    if ($current -and $current.Status -ne 'Stopped') {
        Stop-Service $service
        $current.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20))
    }
}

function Set-LightingService([string]$File) {
    $image = '"' + $File + '" --service'
    $current = Get-CimInstance Win32_Service -Filter "Name='$service'"
    if (!$current) { New-Service -Name $service -DisplayName 'Home Lighting' -BinaryPathName $image -StartupType Manual | Out-Null }
    else {
        $result = Invoke-CimMethod -InputObject $current -MethodName Change -Arguments @{ PathName = $image }
        if ($result.ReturnValue -ne 0) { throw 'Could not update the lighting service executable.' }
    }
    & sc.exe config $service obj= 'NT AUTHORITY\LocalService' start= auto | Out-Null
    if ($LASTEXITCODE) { throw 'Could not set the lighting service account.' }
    & sc.exe failure $service reset= 86400 actions= restart/5000/restart/15000/restart/60000 | Out-Null
    if ($LASTEXITCODE) { throw 'Could not configure lighting service recovery.' }
}

function Start-LightingService([string]$Executable) {
    $marker = Join-Path (Split-Path -Parent $Executable) 'release-version.txt'
    $version = if (Test-Path -LiteralPath $marker -PathType Leaf) {
        (Get-Content -LiteralPath $marker -Raw -Encoding ASCII).Trim()
    }

    Start-Service $service
    $lastFailure = ''
    for ($attempt = 0; $attempt -lt 25; $attempt++) {
        try {
            $serviceProcess = Get-CimInstance Win32_Service -Filter "Name='HomeLighting'"
            $listeners = @(Get-NetTCPConnection -State Listen -LocalPort 38734 | Select-Object -ExpandProperty OwningProcess -Unique)
            if ($listeners.Count -ne 1 -or $listeners[0] -ne $serviceProcess.ProcessId) { throw 'The service does not own its port.' }
            $health = Invoke-RestMethod -Uri 'http://127.0.0.1:38734/health' -TimeoutSec 1
            if ($health.service -eq 'lighting-diagnostics' -and (!$version -or ($health.running -and $health.version -eq $version))) { return }
        } catch { $lastFailure = $_.Exception.Message }
        Start-Sleep -Milliseconds 350
    }
    throw "The lighting service did not respond. $lastFailure"
}

if ($Uninstall) {
    Stop-LightingService
    if (Get-Service $service -ErrorAction SilentlyContinue) {
        & sc.exe delete $service | Out-Null
        if ($LASTEXITCODE) { throw 'Could not remove the lighting service registration.' }
    }
    return
}
$previous = if (Test-Path -LiteralPath $stateFile) { Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json }
if ($Rollback) {
    $next = $previous.previous
    if (!$next -or !(Test-Path -LiteralPath $next -PathType Leaf)) { throw 'No previous lighting release is installed.' }
} else {
    if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'HomeLighting.exe'))) { throw 'Extract the entire installation ZIP first.' }
    if (!(Get-Service $service -ErrorAction SilentlyContinue) -and (Get-NetTCPConnection -State Listen -LocalPort 38734 -ErrorAction SilentlyContinue)) {
        throw 'Stop the running portable lighting process and disable its startup watcher before installing the Windows service.'
    }
    $destination = Join-Path $install ([guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $destination | Out-Null
    Get-ChildItem -LiteralPath $PSScriptRoot | Copy-Item -Destination $destination -Recurse
    $next = Join-Path $destination 'HomeLighting.exe'
}
New-Item -ItemType Directory -Force -Path $data | Out-Null
& icacls.exe $data /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)M' | Out-Null
if ($LASTEXITCODE) { throw 'Could not protect the lighting service data directory.' }
Stop-LightingService
try {
    $database = Join-Path $data 'lighting.sqlite3'
    if (!$Rollback -and (Test-Path -LiteralPath $database -PathType Leaf)) {
        $backup = Join-Path $data ('backups\update-' + [guid]::NewGuid().ToString('N') + '.sqlite3')
        & $next --data $database --backup-to $backup
        if ($LASTEXITCODE) { throw 'The lighting database backup failed.' }
        Write-Host "Database backup: $backup"
    }
    Set-LightingService $next
    Start-LightingService $next
    @{ current = $next; previous = $previous.current } | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8
} catch {
    Stop-LightingService
    if ($previous.current -and (Test-Path -LiteralPath $previous.current -PathType Leaf)) {
        Set-LightingService $previous.current
        Start-LightingService $previous.current
    } else {
        & sc.exe delete $service | Out-Null
    }
    throw
}
