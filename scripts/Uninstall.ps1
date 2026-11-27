$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/Common.ps1"
WithPlatformLock {
    if (!(Test-Path -LiteralPath $InstallRoot)) { return }
    $installed = Get-Item -LiteralPath $InstallRoot
    if (!$installed.PSIsContainer -or ($installed.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        !$installed.Parent -or $installed.FullName -eq $DataRoot -or
        $DataRoot.StartsWith($installed.FullName + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'HomeHub install and data roots are invalid.'
    }
    VerifyPlatform $Platform | Out-Null
    $running = $false
    try { InvokeHomeHub 'ping' | Out-Null; $running = $true } catch {}
    if ($running) {
        InvokeHomeHub 'shutdown' | Out-Null
        InvokeHomeHub 'wait-exit' | Out-Null
    }
    if ($InstallRoot -eq (Join-Path $env:LOCALAPPDATA 'Programs\HomeHub')) {
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $task = Get-ScheduledTask -TaskName "HomeHub $sid" -ErrorAction SilentlyContinue
        if ($task -and @($task.Actions | Where-Object { $_.Execute -eq "$InstallRoot\HomeHub.exe" -or
            $_.Arguments -like "*$InstallRoot\scripts\Manage.ps1*" }).Count -eq @($task.Actions).Count) {
            Unregister-ScheduledTask -InputObject $task -Confirm:$false
        }
        $link = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'HomeHub.lnk'
        if (Test-Path -LiteralPath $link) {
            $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
            if ($shortcut.TargetPath -in "$InstallRoot\HomeHub.exe","$InstallRoot\Start.cmd") {
                Remove-Item -LiteralPath $link -Force
            }
        }
    }
    # Leave every data generation and state pointer available for reinstall.
    $name = '.homehub-remove-' + [guid]::NewGuid().ToString('N')
    $retired = Join-Path $installed.Parent.FullName $name
    for ($attempt = 0; ; $attempt++) {
        try { [IO.Directory]::Move($installed.FullName, $retired); break }
        catch [IO.IOException] {
            if ($attempt -ge 12) { throw }
            Start-Sleep -Milliseconds 250
        }
    }
    $target = Get-Item -LiteralPath $retired
    if ($target.Name -ceq $name -and $target.Parent.FullName -eq $installed.Parent.FullName -and
        !($target.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $target.FullName -Recurse -Force
    }
}
