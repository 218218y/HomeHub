[CmdletBinding()]
param([switch]$AtLogon)

$ErrorActionPreference = 'Stop'
$data = Join-Path $env:LOCALAPPDATA 'SwitcherLocal'
$requirements = Join-Path $PSScriptRoot 'requirements.txt'
$launcher = Join-Path $PSScriptRoot 'Start.ps1'
$python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
$update = Test-Path -LiteralPath $python -PathType Leaf
if (!$update) {
    & py.exe -3.14 -m venv (Join-Path $PSScriptRoot '.venv')
    if ($LASTEXITCODE -ne 0) { throw 'Python 3.14 is required.' }
}
& $python -c 'import sys; sys.exit(sys.version_info[:2] != (3, 14))'
if ($LASTEXITCODE -ne 0) { throw 'The Switcher environment must use Python 3.14.' }

if ($update) {
    & $python -m pip install --disable-pip-version-check --dry-run -r $requirements
    if ($LASTEXITCODE -ne 0) { throw 'Update preflight failed. The current service was kept running.' }
    New-Item -ItemType Directory -Force -Path $data | Out-Null
    $rollback = Join-Path $data 'previous-requirements.txt'
    $previous = & $python -m pip freeze
    if ($LASTEXITCODE -ne 0) { throw 'Could not capture the current dependencies.' }
    $previous | Set-Content -LiteralPath $rollback -Encoding Ascii
    $database = Join-Path $data 'switcher.sqlite3'
    if (Test-Path -LiteralPath $database -PathType Leaf) {
        & $python -c "import sqlite3,sys; a=sqlite3.connect(sys.argv[1]); b=sqlite3.connect(sys.argv[2]); a.backup(b); sys.exit(b.execute('PRAGMA quick_check').fetchone() != ('ok',))" $database (Join-Path $data 'previous-switcher.sqlite3')
        if ($LASTEXITCODE -ne 0) { throw 'Could not verify the pre-update database backup.' }
    }
    & $launcher -Stop
    if (Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 38735 -State Listen -ErrorAction SilentlyContinue) {
        throw 'The local port is still in use. Dependency files were not changed.'
    }
}
try {
    & $python -m pip install --disable-pip-version-check -r $requirements
    if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
    & $launcher -NoBrowser
} catch {
    if ($update) {
        & $launcher -Stop
        & $python -m pip install --disable-pip-version-check -r $rollback
        if ($LASTEXITCODE -eq 0) {
            Write-Warning "Previous dependency versions restored. Database backup is in $data."
        } else {
            Write-Warning "Dependency recovery failed. The previous dependency list is in $rollback."
        }
    }
    throw
}
if ($AtLogon) {
    $user = [Security.Principal.WindowsIdentity]::GetCurrent()
    $homeHub = Get-ScheduledTask -TaskName "Camera Hub - $($user.User.Value)" -ErrorAction SilentlyContinue
    if ($homeHub -and $homeHub.State -ne 'Disabled') {
        Write-Output 'Home Hub manages Switcher startup and recovery.'
        return
    }
    $arguments = '//B //Nologo "{0}" /quiet' -f (Join-Path $PSScriptRoot 'StartHidden.vbs')
    $action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\wscript.exe') -Argument $arguments -WorkingDirectory $PSScriptRoot
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user.Name
    $trigger.Delay = 'PT10S'
    $recovery = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5)
    $principal = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName "Switcher Local - $($user.User.Value)" -Action $action -Trigger @($trigger, $recovery) -Principal $principal -Settings $settings -Force | Out-Null
}
