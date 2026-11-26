[CmdletBinding()]
param(
    [switch]$NoBrowser,
    [switch]$Watch,
    [switch]$Managed,
    [switch]$CamerasOnly,
    [string]$Go2RtcDirectory = 'C:\go2rtc_win64'
)

$ErrorActionPreference = 'Stop'
$hubPort = if ($env:CAMERA_HUB_PORT) { [int]$env:CAMERA_HUB_PORT } else { 38732 }
$hubUrl = "http://127.0.0.1:$hubPort"
$go2rtcUrl = 'http://127.0.0.1:38736'
$logDirectory = Join-Path $env:LOCALAPPDATA 'CameraHub'
$logPath = Join-Path $logDirectory 'startup.log'
$ownedEngines = @{}
$misses = @{}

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
        $clock = [Diagnostics.Stopwatch]::StartNew()
        while ($clock.Elapsed.TotalSeconds -lt 12) {
            if (& $Check) {
                if ($Watch) { $ownedEngines[$Name] = $Process }
                return
            }
            if ($Process.HasExited) { throw "$Name exited with code $($Process.ExitCode)." }
            Start-Sleep -Milliseconds 250
        }
        throw "$Name did not become ready on its local port."
    } catch {
        if (!$Process.HasExited) { $Process.Kill(); [void]$Process.WaitForExit(3000) }
        throw
    } finally {
        if (!$ownedEngines.ContainsKey($Name)) { $Process.Dispose() }
    }
}

function Test-EngineRecovery([scriptblock]$Check, [string]$Name) {
    if (& $Check) {
        $misses[$Name] = 0
        return $false
    }
    $process = $ownedEngines[$Name]
    if (!$process) { return $true }
    if (!$process.HasExited) {
        $misses[$Name]++
        if ($misses[$Name] -lt 2) { return $false }
        $process.Kill()
        if (!$process.WaitForExit(3000)) { throw "$Name did not exit after failing two health checks." }
    }
    $process.Dispose()
    $ownedEngines.Remove($Name)
    $misses[$Name] = 0
    return $true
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
    if (!(Test-EngineRecovery { Test-Go2Rtc } 'go2rtc')) { return }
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
    if (!(Test-EngineRecovery { Test-Hub } 'Camera Hub')) { return }
    Assert-AvailablePort $hubPort
    if (!$env:CAMERA_GO2RTC_CONFIG) { $env:CAMERA_GO2RTC_CONFIG = Join-Path $Go2RtcDirectory 'go2rtc.yaml' }
    $node = Get-Command node.exe -ErrorAction Stop
    $process = Start-WithoutConsole $node.Source $PSScriptRoot ('"{0}"' -f (Join-Path $PSScriptRoot 'server.mjs'))
    Wait-Service { Test-Hub } $process 'Camera Hub'
}

function Start-CameraEngines {
    $lock = New-Object Threading.Mutex($false, "Local\CameraHubStart-$hubPort")
    $owned = $false
    $success = $true
    try {
        try { $owned = $lock.WaitOne(30000) }
        catch [Threading.AbandonedMutexException] { $owned = $true }
        if (!$owned) { throw 'Another Camera Hub launch is still in progress.' }
        try { Start-Hub }
        catch { $success = $false; Write-StartupFailure 'Camera Hub' $_.Exception.Message }
        try { Start-Go2Rtc }
        catch { $success = $false; Write-StartupFailure 'go2rtc' $_.Exception.Message }

        return $success
    } finally {
        if ($owned) { $lock.ReleaseMutex() }
        $lock.Dispose()
    }
}

function Start-HomeApps {
    if ($CamerasOnly) { return $true }
    $success = $true
    $powershell = Join-Path $PSHOME 'powershell.exe'
    if (!(Test-Path -LiteralPath $powershell)) { $powershell = (Get-Process -Id $PID).Path }
    $launchers = [ordered]@{
        dreame = Join-Path $env:LOCALAPPDATA 'Programs\DreameWebControl\start.ps1'
        climate = Join-Path (Split-Path -Parent $PSScriptRoot) 'climate\Start.ps1'
        lighting = Join-Path (Split-Path -Parent $PSScriptRoot) 'lighting\Start.ps1'
        switcher = Join-Path (Split-Path -Parent $PSScriptRoot) 'switcher\Start.ps1'
    }
    $running = foreach ($app in $launchers.Keys) {
        $launcher = $launchers[$app]
        if (!(Test-Path -LiteralPath $launcher -PathType Leaf)) { continue }
        $options = switch ($app) { dreame { ' -Background' }; switcher { ' -Managed' }; default { '' } }
        try {
            $process = Start-WithoutConsole $powershell (Split-Path -Parent $launcher) (
                '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -NoBrowser{1}' -f $launcher, $options)
            @{ name = $app; process = $process; timer = [Diagnostics.Stopwatch]::StartNew() }
        } catch {
            $success = $false
            Write-StartupFailure $app $_.Exception.Message
        }
    }
    foreach ($launch in $running) {
        try {
            $left = [Math]::Max(0, 25000 - $launch.timer.ElapsedMilliseconds)
            if (!$launch.process.WaitForExit([int]$left)) {
                $launch.process.Kill()
                throw 'The launcher exceeded its 25 second deadline.'
            }
            if ($launch.process.ExitCode -ne 0) { throw "The launcher exited with code $($launch.process.ExitCode)." }
        } catch {
            $success = $false
            Write-StartupFailure $launch.name $_.Exception.Message
        } finally { $launch.process.Dispose() }
    }
    return $success
}

$ready = Start-CameraEngines
$homeReady = Start-HomeApps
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
            Start-CameraEngines | Out-Null
            Start-HomeApps | Out-Null
        }
    } finally {
        if ($owned) { $monitor.ReleaseMutex() }
        $monitor.Dispose()
    }
}
if ($Managed -and (!$ready -or !$homeReady)) { exit 1 }
Write-Output "$hubUrl/"
