param(
    [switch] $Uninstall, [switch] $Rollback, [switch] $NoStartup, [switch] $NoLaunch,
    [switch] $NoIntegration, [switch] $NoBrowser, [switch] $RemoveAccountData
)
$ErrorActionPreference = 'Stop'
if (($Uninstall -and $Rollback) -or ($RemoveAccountData -and !$Uninstall)) {
    throw 'Choose one operation. Account data can only be removed during uninstall.'
}
$programs = Join-Path $env:LOCALAPPDATA 'Programs'
$target = Join-Path $programs 'DreameWebControl'
$previous = Join-Path $programs 'DreameWebControl.previous'
$stage = Join-Path $programs ('DreameWebControl.stage-' + [guid]::NewGuid().ToString('N'))
$retired = Join-Path $programs ('DreameWebControl.retired-' + [guid]::NewGuid().ToString('N'))
$engine = Join-Path $target 'DreameBridge.exe'
$launcher = Join-Path $target 'start.ps1'
$quietLauncher = Join-Path $target 'StartHidden.vbs'
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'Dreame Web Control.lnk'
$desktop = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Dreame Web Control.lnk'
$scriptHost = Join-Path $env:SystemRoot 'System32\wscript.exe'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$taskName = 'Dreame Web Control ' + $identity.User.Value
$port = if ($env:DREAME_PORT) { [int]$env:DREAME_PORT } else { 38731 }
if ($port -lt 1 -or $port -gt 65535) { throw 'Invalid DREAME_PORT.' }
$url = "http://127.0.0.1:$port/"

function Assert-Child([string] $path, [string] $parent) {
    $full = [IO.Path]::GetFullPath($path)
    if ([IO.Path]::GetDirectoryName($full) -ne [IO.Path]::GetFullPath($parent)) {
        throw 'Unexpected installation directory.'
    }
    if (Test-Path -LiteralPath $full) {
        $item = Get-Item -LiteralPath $full -Force
        if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Unexpected installation directory type.'
        }
    }
}

function Remove-Tree([string] $path, [string] $parent) {
    Assert-Child $path $parent
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
}

function Move-Release([string] $from, [string] $to) {
    Assert-Child $from $programs
    Assert-Child $to $programs
    if (Test-Path -LiteralPath $to) { throw 'Release destination already exists.' }
    Move-Item -LiteralPath $from -Destination $to
}

function Stop-Bridge {
    if (!$NoIntegration -and (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    }
    $running = @(Get-Process -Name DreameBridge -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $engine })
    foreach ($process in $running) {
        Stop-Process -Id $process.Id -ErrorAction SilentlyContinue
        if (!$process.WaitForExit(5000)) { throw 'The installed bridge did not stop.' }
    }
}

function Start-VerifiedRelease {
    $manifestPath = Join-Path $target 'dist\version.json'
    $version = if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
        (Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json).version
    }
    & $launcher -Background -NoBrowser
    $service = Invoke-RestMethod -Uri ($url + 'health') -TimeoutSec 3
    if ($service.service -ne 'dreame-bridge' -or $service.apiVersion -ne 1 -or
        ($version -and $service.version -ne $version)) { throw 'The installed bridge failed its version check.' }
    $html = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 3
    if ($html.StatusCode -ne 200 -or !$html.Content) { throw 'The installed web app did not start.' }
}

function Write-Shortcut([string] $path, [string] $extra) {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($path)
    $shortcut.TargetPath = $scriptHost
    $shortcut.Arguments = '//B //Nologo "{0}" {1}' -f $quietLauncher, $extra
    $shortcut.WorkingDirectory = $target
    $shortcut.Save()
}

New-Item -ItemType Directory -Path $programs -Force | Out-Null
Assert-Child $programs $env:LOCALAPPDATA
Assert-Child $target $programs
Assert-Child $previous $programs
Push-Location -LiteralPath $programs
try {
    if ($Uninstall) {
        Stop-Bridge
        if (!$NoIntegration) {
            Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
            foreach ($file in $startup, $desktop) {
                if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
            }
        }
        Remove-Tree $target $programs
        Remove-Tree $previous $programs
        if ($RemoveAccountData) { Remove-Tree (Join-Path $env:LOCALAPPDATA 'DreameWebControl') $env:LOCALAPPDATA }
        Write-Host 'Dreame Web Control was removed.'
        return
    }

    if ($Rollback) {
        if (!(Test-Path -LiteralPath (Join-Path $previous 'DreameBridge.exe'))) { throw 'No previous release is available.' }
        Stop-Bridge
        if (Test-Path -LiteralPath $target) { Move-Release $target $stage }
        try {
            Move-Release $previous $target
            if (!$NoLaunch) { Start-VerifiedRelease }
        } catch {
            if ((Test-Path -LiteralPath $target) -and !(Test-Path -LiteralPath $previous)) {
                Stop-Bridge
                Move-Release $target $previous
            }
            if (Test-Path -LiteralPath $stage) { Move-Release $stage $target }
            throw
        }
        if (Test-Path -LiteralPath $stage) { Move-Release $stage $previous }
    } else {
        if ($PSScriptRoot -eq $target) { throw 'Run Install.cmd from the extracted download.' }
        $files = 'DreameBridge.exe', 'dist', 'licenses', 'docs', 'start.ps1', 'StartHidden.vbs', 'install.ps1', 'measure.ps1',
            'Install.cmd', 'Uninstall.cmd', 'README.md', 'config.example.env'
        if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'dist\version.json') -PathType Leaf) -or
            !(Test-Path -LiteralPath (Join-Path $PSScriptRoot 'dist\index.html') -PathType Leaf)) {
            throw 'Extract the complete Windows package.'
        }
        New-Item -ItemType Directory -Path $stage | Out-Null
        try {
            foreach ($name in $files) {
                Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $stage -Recurse
            }
            if (!(Test-Path -LiteralPath (Join-Path $stage 'DreameBridge.exe') -PathType Leaf)) {
                throw 'The staged release is incomplete.'
            }
            Stop-Bridge
            if (Test-Path -LiteralPath $previous) { Move-Release $previous $retired }
            $placed = $false
            try {
                if (Test-Path -LiteralPath $target) { Move-Release $target $previous }
                Move-Release $stage $target
                $placed = $true
                if (!$NoLaunch) { Start-VerifiedRelease }
            } catch {
                $failure = $_
                if ($placed) {
                    Stop-Bridge
                    Remove-Tree $target $programs
                }
                $restored = $false
                if (!(Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath $previous)) {
                    Move-Release $previous $target
                    $restored = $true
                }
                if (Test-Path -LiteralPath $retired) { Move-Release $retired $previous }
                if ($restored -and !$NoLaunch) {
                    try {
                        Start-VerifiedRelease
                        if (!$NoIntegration -and (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) {
                            Start-ScheduledTask -TaskName $taskName
                        }
                        Write-Warning 'The previous release was restored and is serving requests.'
                    } catch { Write-Warning 'The previous files were restored. Restart the previous release after resolving the startup failure.' }
                }
                throw $failure
            }
            Remove-Tree $retired $programs
        } finally {
            Remove-Tree $stage $programs
        }
    }

    $supervised = $false
    if (!$NoIntegration) {
        if (!(Test-Path -LiteralPath $quietLauncher -PathType Leaf)) {
            Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'StartHidden.vbs') -Destination $quietLauncher
        }
        Write-Shortcut $desktop ''
        if (!$NoStartup -and (Select-String -LiteralPath $launcher -Pattern '\$Supervised' -Quiet)) {
            try {
                $action = New-ScheduledTaskAction -Execute $scriptHost -WorkingDirectory $target -Argument (
                    '//B //Nologo "{0}" /supervised' -f $quietLauncher)
                $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
                $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
                $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
                    -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
                Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
                $supervised = $true
            } catch {
                Write-Warning 'Task Scheduler was unavailable. The Startup shortcut will be used.'
            }
        }
        if (!$supervised) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue }
        if (!$NoStartup -and !$supervised) { Write-Shortcut $startup '/quiet' }
        elseif (Test-Path -LiteralPath $startup) { Remove-Item -LiteralPath $startup -Force }
    }
    if (!$NoLaunch) {
        if ($supervised) { Start-ScheduledTask -TaskName $taskName }
        if (!$NoBrowser) { Start-Process $url }
    }
    if (Test-Path -LiteralPath $previous) {
        Write-Host 'A previous release is available. Run install.ps1 -Rollback to restore it.'
    }
} finally { Pop-Location }
