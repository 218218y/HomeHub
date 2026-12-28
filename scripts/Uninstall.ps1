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
    $identityPaths = @($PlatformPointer, "$InstallRoot/HomeHub.exe", "$InstallRoot/Start.cmd", "$InstallRoot/Manage.cmd")
    foreach ($path in $identityPaths) {
        $entry = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        if (!$entry -or $entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'The target directory could not be identified as an installed HomeHub. Its contents were preserved.'
        }
    }
    WritePlatformRecord $PlatformTransaction '{"format":1,"action":"uninstall"}'
    try {
    $trusted = try { VerifyPlatform $Platform | Out-Null; $Platform } catch {
        try { $package = PackagePath 'platform'; VerifyPlatform $package | Out-Null; $package } catch { $null }
    }
    StopExistingHomeHub $trusted
    $installEnrollment = Join-Path $InstallRoot 'cluster-enrollment.json'
    $retainedEnrollment = Join-Path $DataRoot 'state/cluster-enrollment.json'
    if ((HomeHubEnrollmentExists $installEnrollment) -and !(HomeHubEnrollmentExists $retainedEnrollment)) {
        $record = Get-Item -LiteralPath $installEnrollment -Force
        if ($record.PSIsContainer -or ($record.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $record.Length -gt 4096) {
            throw 'The enrollment record must be recovered before uninstalling HomeHub.'
        }
        InitializeDataDirectory
        [IO.Directory]::CreateDirectory((Split-Path -Parent $retainedEnrollment)) | Out-Null
        WritePlatformRecord $retainedEnrollment ([IO.File]::ReadAllText($installEnrollment))
    }
    if ($InstallRoot -eq (Join-Path $env:LOCALAPPDATA 'Programs\HomeHub')) {
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $task = Get-ScheduledTask -TaskName "HomeHub $sid" -ErrorAction SilentlyContinue
        if ($task -and @($task.Actions | Where-Object { $_.Execute -eq "$InstallRoot\HomeHub.exe" -or
            $_.Arguments -like "*$InstallRoot\scripts\Manage.ps1*" }).Count -eq @($task.Actions).Count) {
            Unregister-ScheduledTask -InputObject $task -Confirm:$false
        }
        if (Test-Path -LiteralPath $RemoteDesktopLink) { Remove-Item -LiteralPath $RemoteDesktopLink -Recurse -Force }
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
    } finally { if ([IO.File]::Exists($PlatformTransaction)) { [IO.File]::Delete($PlatformTransaction) } }
}
