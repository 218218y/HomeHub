[CmdletBinding(DefaultParameterSetName = 'Enable')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Enable')][switch]$Enable,
    [Parameter(Mandatory, ParameterSetName = 'Disable')][switch]$Disable,
    [Parameter(ParameterSetName = 'Enable')][switch]$Consolidate,
    [string]$Go2RtcDirectory = 'C:\go2rtc_win64'
)

$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'Camera Hub - ' + $user.User.Value
if ($Disable) {
    $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($existing) { Disable-ScheduledTask -InputObject $existing | Out-Null }
    return
}

$script = Join-Path $PSScriptRoot 'Start.ps1'
$source = Join-Path $PSScriptRoot 'QuietStart.cs'
$launcher = Join-Path $PSScriptRoot 'build\QuietStart.exe'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
New-Item -ItemType Directory -Path (Split-Path -Parent $launcher) -Force | Out-Null
if (!(Test-Path -LiteralPath $launcher -PathType Leaf) -or
    (Get-Item -LiteralPath $source).LastWriteTimeUtc -gt (Get-Item -LiteralPath $launcher).LastWriteTimeUtc) {
    & $compiler /nologo /warnaserror /optimize+ /target:winexe "/out:$launcher" $source
    if ($LASTEXITCODE) { throw 'Could not build the Home Hub launcher.' }
}
$arguments = '"{0}" -Managed -NoBrowser -Go2RtcDirectory "{1}"' -f $script, $Go2RtcDirectory
$action = New-ScheduledTaskAction -Execute $launcher -Argument $arguments -WorkingDirectory $PSScriptRoot
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user.Name
$logon.Delay = 'PT10S'
$recovery = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5)
$principal = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
$scheduling = @{
    StartWhenAvailable = $true
    MultipleInstances = 'IgnoreNew'
    AllowStartIfOnBatteries = $true
    DontStopIfGoingOnBatteries = $true
    ExecutionTimeLimit = (New-TimeSpan -Minutes 3)
    RestartCount = 2
    RestartInterval = (New-TimeSpan -Minutes 1)
}
$settings = New-ScheduledTaskSettingsSet @scheduling
Register-ScheduledTask -TaskName $name -Action $action -Trigger @($logon, $recovery) -Principal $principal -Settings $settings -Force | Out-Null

if ($Consolidate) {
    $run = Start-Process -FilePath $launcher -ArgumentList $arguments -WindowStyle Hidden -PassThru
    try {
        if (!$run.WaitForExit(60000) -or $run.ExitCode -ne 0) {
            throw 'Home Hub startup did not pass its health checks. The old tasks were kept.'
        }
    } finally { $run.Dispose() }
    foreach ($legacy in "Dreame Web Control $($user.User.Value)", "Home Lighting - $($user.User.Value)", "Switcher Local - $($user.User.Value)") {
        $existing = Get-ScheduledTask -TaskName $legacy -ErrorAction SilentlyContinue
        if ($existing -and $existing.State -ne 'Disabled') { Disable-ScheduledTask -InputObject $existing | Out-Null }
    }
}

$shell = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
$shortcut = $shell.CreateShortcut((Join-Path $desktop 'Home Hub.lnk'))
$shortcut.TargetPath = $launcher
$shortcut.Arguments = '"{0}" -Go2RtcDirectory "{1}"' -f $script, $Go2RtcDirectory
$shortcut.WorkingDirectory = $PSScriptRoot
$shortcut.Save()
Start-ScheduledTask -TaskName $name
