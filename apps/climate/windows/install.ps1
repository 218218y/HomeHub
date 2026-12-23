[CmdletBinding()]
param([switch]$Uninstall, [switch]$Rollback)
$ErrorActionPreference = 'Stop'
$service = 'TadiranClimate'
$installRoot = Join-Path $env:ProgramFiles 'TadiranSmartClimate'
$data = Join-Path $env:ProgramData 'TadiranSmartClimate'
$port = 38733
$url = "http://127.0.0.1:$port/"
$principal = [Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Open Install.cmd using Run as administrator. To run without installing, open TadiranClimate.exe.'
}
$desktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
$shortcut = Join-Path $desktop 'Tadiran Smart Climate.url'

function StopClimate {
    $current = Get-Service $service -ErrorAction SilentlyContinue
    if ($current -and $current.Status -ne 'Stopped') {
        Stop-Service $service
        $current.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20))
    }
}

function SetImage([string]$Exe) {
    if (-not (Get-Service $service -ErrorAction SilentlyContinue)) {
        $params = @{ Name = $service; DisplayName = 'Tadiran Smart Climate'; BinaryPathName = ('"' + $Exe + '" --service'); StartupType = 'Manual' }
        New-Service @params | Out-Null
    } else {
        $existing = Get-CimInstance Win32_Service -Filter "Name='$service'"
        $result = Invoke-CimMethod -InputObject $existing -MethodName Change -Arguments @{ PathName = ('"' + $Exe + '" --service') }
        if ($result.ReturnValue -ne 0) { throw "Could not update service executable ($($result.ReturnValue))." }
    }
    & sc.exe config $service obj= 'NT AUTHORITY\LocalService' start= auto | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not configure Windows service account.' }
    & sc.exe failure $service reset= 86400 actions= restart/5000/restart/15000/restart/60000 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not configure automatic service recovery.' }
}

function StartClimate([string]$Executable) {
    $marker = Join-Path (Split-Path -Parent $Executable) 'release-version.txt'
    $version = if (Test-Path -LiteralPath $marker -PathType Leaf) {
        (Get-Content -LiteralPath $marker -Raw -Encoding ASCII).Trim()
    }

    Start-Service $service
    $lastFailure = ''
    $until = [DateTime]::UtcNow.AddSeconds(25)
    do {
        try {
            $page = Invoke-WebRequest -Uri $url -UseBasicParsing -SessionVariable climateSession -TimeoutSec 2
            $health = Invoke-RestMethod -Uri "${url}api/health" -WebSession $climateSession -TimeoutSec 2
            $serviceProcess = Get-CimInstance Win32_Service -Filter "Name='TadiranClimate'"
            $listeners = @(Get-NetTCPConnection -State Listen -LocalPort 38733 | Select-Object -ExpandProperty OwningProcess -Unique)
            if ($listeners.Count -ne 1 -or $listeners[0] -ne $serviceProcess.ProcessId) { throw 'The service does not own its port.' }
            if ($page.StatusCode -eq 200 -and $health.running -and (!$version -or $health.version -eq $version)) { return }
        } catch { $lastFailure = $_.Exception.Message }
        Start-Sleep -Milliseconds 700
    } while ([DateTime]::UtcNow -lt $until)
    throw "Climate service did not respond on its local address. $lastFailure"
}

$stateFile = Join-Path $installRoot 'install.json'
if ($Uninstall) {
    StopClimate
    if (Get-Service $service -ErrorAction SilentlyContinue) {
        & sc.exe delete $service | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not remove Windows service.' }
    }
    if (Test-Path -LiteralPath $shortcut) { Remove-Item -LiteralPath $shortcut }
    $expected = Join-Path $env:ProgramFiles 'TadiranSmartClimate'
    if ((Test-Path -LiteralPath $installRoot) -and (Resolve-Path -LiteralPath $installRoot).Path -eq $expected) {
        if ((Get-Item -LiteralPath $installRoot).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Install directory is a junction.' }
        Remove-Item -LiteralPath $expected -Recurse
    }
    return
}

$old = $null
if (Test-Path -LiteralPath $stateFile) { $old = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json }
if ($Rollback) {
    if (-not $old -or -not $old.previous -or -not (Test-Path -LiteralPath $old.previous)) { throw 'No previous release is installed.' }
    $next = $old.previous
} else {
    if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'TadiranClimate.exe'))) {
        throw 'Extract the entire installation archive first.'
    }
    if (-not $old -and (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)) {
        throw 'Exit the portable TadiranClimate process before installing the Windows service.'
    }
    $new = Join-Path $installRoot ([guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $new | Out-Null
    Get-ChildItem -LiteralPath $PSScriptRoot | Copy-Item -Destination $new -Recurse
    $next = Join-Path $new 'TadiranClimate.exe'
}

New-Item -ItemType Directory -Force -Path $data | Out-Null
& icacls.exe $data /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)M' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not configure the service data directory.' }
StopClimate
try {
    $database = Join-Path $data 'climate.sqlite3'
    if (!$Rollback -and (Test-Path -LiteralPath $database -PathType Leaf)) {
        $backup = Join-Path $data ('backups\update-' + [guid]::NewGuid().ToString('N') + '.sqlite3')
        & $next --data $data --backup-to $backup
        if ($LASTEXITCODE) { throw 'The climate database backup failed.' }
        Write-Host "Database backup: $backup"
    }
    SetImage $next
    StartClimate $next
    @{ current = $next; previous = if ($old) { $old.current } else { $null } } |
        ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8
    @('[InternetShortcut]', "URL=$url") | Set-Content -LiteralPath $shortcut -Encoding ASCII
} catch {
    StopClimate
    if ($old -and (Test-Path -LiteralPath $old.current)) {
        SetImage $old.current
        StartClimate $old.current
    } else {
        & sc.exe delete $service | Out-Null
    }
    throw
}
