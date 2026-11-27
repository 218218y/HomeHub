$ErrorActionPreference = 'Stop'
$RootDirectory = Split-Path -Parent $PSScriptRoot
$InstallRoot = if ($env:HOMEHUB_INSTALL) { [IO.Path]::GetFullPath($env:HOMEHUB_INSTALL) } else { Join-Path $env:LOCALAPPDATA 'Programs\HomeHub' }
$DataRoot = if ($env:HOMEHUB_DATA) { [IO.Path]::GetFullPath($env:HOMEHUB_DATA) } else { Join-Path $env:LOCALAPPDATA 'HomeHub' }
$env:HOMEHUB_INSTALL = $InstallRoot
$env:HOMEHUB_DATA = $DataRoot
$PlatformPointer = Join-Path $InstallRoot 'platform.active'
function CurrentPlatform {
    if (!(Test-Path -LiteralPath $PlatformPointer)) { return (Join-Path $InstallRoot 'platform') }
    $key = [IO.File]::ReadAllText($PlatformPointer).Trim()
    if ($key -cnotmatch '^[a-f0-9]{32}$') { throw 'Invalid platform release pointer.' }
    return (Join-Path $InstallRoot "runtime/$key")
}
$Platform = CurrentPlatform
$Node = Join-Path $Platform 'node.exe'
$PowerShellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$env:NODE_OPTIONS = $null

function PackagePath([string]$Name) {
    $folder = Join-Path $RootDirectory 'artifacts'
    $pointer = Join-Path $folder "$Name.latest"
    if (!(Test-Path -LiteralPath $pointer)) { throw "No package for $Name in artifacts. Build it from source first." }
    $nameId = [IO.File]::ReadAllText($pointer).Trim()
    if ($nameId -cnotmatch ('^' + [regex]::Escape($Name) + '-[a-f0-9]{32}$')) { throw "Invalid package pointer for $Name." }
    return (Join-Path $folder $nameId)
}
function FileDigest([string]$Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::OpenRead($Path)
        try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
        finally { $stream.Dispose() }
    } finally { $sha.Dispose() }
}
function VerifyPlatform([string]$Path) {
    $manifest = Get-Content -LiteralPath (Join-Path $Path 'release.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.id -ne 'platform' -or $manifest.apiVersion -ne 1 -or $manifest.buildId -cnotmatch '^[a-f0-9]{32}$') {
        throw 'Invalid platform manifest.'
    }
    if ((Get-Item -LiteralPath $Path).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Platform path is a reparse point.' }
    $items = Get-ChildItem -LiteralPath $Path -Force
    if (@($items | Where-Object { $_.PSIsContainer -or ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) }).Count) {
        throw 'Unexpected platform package entry.'
    }
    $files = @($items | Where-Object Name -ne 'release.json')
    if ($files.Count -ne @($manifest.files.PSObject.Properties).Count) { throw 'Platform package file count mismatch.' }
    foreach ($file in $files) {
        if ((FileDigest $file.FullName) -ne $manifest.files.($file.Name)) {
            throw 'Platform package SHA256 failed.'
        }
    }
    return $manifest.buildId
}
function StagePlatform([string]$Source) {
    $buildId = VerifyPlatform $Source
    $directory = Join-Path $InstallRoot 'runtime'
    $candidate = Join-Path $directory $buildId
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    if (!(Test-Path -LiteralPath $candidate)) {
        $temporary = Join-Path $directory ('.stage-' + [guid]::NewGuid().ToString('N'))
        Copy-Item -LiteralPath $Source -Destination $temporary -Recurse
        VerifyPlatform $temporary | Out-Null
        Move-Item -LiteralPath $temporary -Destination $candidate
    }
    VerifyPlatform $candidate | Out-Null
    if ((FileDigest "$candidate/release.json") -ne (FileDigest "$Source/release.json")) {
        throw 'Platform build ID already belongs to a different package.'
    }
    return $buildId
}
function SelectPlatform([string]$BuildId) {
    $temporary = "$PlatformPointer.$([guid]::NewGuid().ToString('N')).tmp"
    [IO.File]::WriteAllText($temporary, $BuildId)
    if (Test-Path -LiteralPath $PlatformPointer) { [IO.File]::Replace($temporary, $PlatformPointer, [NullString]::Value) }
    else { [IO.File]::Move($temporary, $PlatformPointer) }
    $script:Platform = CurrentPlatform
    $script:Node = Join-Path $Platform 'node.exe'
}
function WithPlatformLock([scriptblock]$Action) {
    $mutex = [Threading.Mutex]::new($false, 'Local\HomeHub-platform-install')
    $held = $false
    try {
        try { $held = $mutex.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held) { throw 'Another HomeHub installation is in progress.' }
        & $Action
    } finally {
        if ($held) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}
function CopyLaunchers {
    New-Item -ItemType Directory -Path "$InstallRoot/scripts" -Force | Out-Null
    Copy-Item -LiteralPath "$PSScriptRoot/Common.ps1","$PSScriptRoot/Manage.ps1" -Destination "$InstallRoot/scripts"
    Copy-Item -LiteralPath "$RootDirectory/Manage.cmd","$RootDirectory/Start.cmd" -Destination $InstallRoot
}
function InitializeDataDirectory {
    if (!(Test-Path -LiteralPath $DataRoot)) {
        New-Item -ItemType Directory -Path $DataRoot -Force | Out-Null
    }
    $item = Get-Item -LiteralPath $DataRoot
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'HomeHub data must be a regular directory.'
    }
    $current = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @($current.Value, 'S-1-5-18', 'S-1-5-32-544')) {
        $identity = New-Object Security.Principal.SecurityIdentifier($sid)
        $rule = New-Object Security.AccessControl.FileSystemAccessRule(
            $identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'
        )
        $acl.AddAccessRule($rule)
    }
    if ($PSVersionTable.PSEdition -eq 'Core') {
        [IO.FileSystemAclExtensions]::SetAccessControl([IO.DirectoryInfo]::new($DataRoot), $acl)
    } else {
        [IO.DirectoryInfo]::new($DataRoot).SetAccessControl($acl)
    }
}
function InstallPlatform {
    WithPlatformLock {
        InitializeDataDirectory
        if (!(Test-Path -LiteralPath (Join-Path (CurrentPlatform) 'node.exe'))) {
            $key = StagePlatform (PackagePath 'platform')
            SelectPlatform $key
        } else {
            $script:Platform = CurrentPlatform
            $script:Node = Join-Path $Platform 'node.exe'
        }
        VerifyPlatform $Platform | Out-Null
        CopyLaunchers
        InvokeHomeHub 'init' | Out-Null
    }
}
function UpdatePlatform {
    WithPlatformLock {
        if (!(Test-Path -LiteralPath $PlatformPointer)) { throw 'Install a versioned HomeHub platform first.' }
        $previous = [IO.File]::ReadAllText($PlatformPointer).Trim()
        $next = StagePlatform (PackagePath 'platform')
        if ($next -eq $previous) { return }
        StartHomeHubSupervisor
        InvokeHomeHub 'shutdown' | Out-Null
        InvokeHomeHub 'wait-exit' | Out-Null
        try {
            SelectPlatform $next
            StartHomeHubSupervisor
            CopyLaunchers
        } catch {
            if ((CurrentPlatform) -eq (Join-Path $InstallRoot "runtime/$next")) {
                try { InvokeHomeHub 'shutdown' | Out-Null; InvokeHomeHub 'wait-exit' | Out-Null } catch {}
            }
            SelectPlatform $previous
            StartHomeHubSupervisor
            throw 'Platform update failed. Previous runtime selected.'
        }
    }
}
function InvokeHomeHub([string]$Verb, [string[]]$Arguments = @()) {
    if (!(Test-Path -LiteralPath $Node)) { throw 'HomeHub platform is missing. Run Install.cmd.' }
    & $Node --no-warnings (Join-Path $Platform 'cli.mjs') $Verb @Arguments
    if ($LASTEXITCODE) { throw "HomeHub $Verb failed." }
}
function StartHomeHubSupervisor {
    if (!(Test-Path -LiteralPath $Node)) { throw 'HomeHub platform is missing. Run Install.cmd.' }
    $watch = Join-Path $Platform 'Watch.ps1'
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -InstallRoot "{1}" -DataRoot "{2}"' -f $watch,$InstallRoot,$DataRoot
    Start-Process -FilePath $PowerShellExe -ArgumentList $arguments -WindowStyle Hidden
    InvokeHomeHub 'wait' | Out-Null
}
function EnableHomeHubStartup {
    $legacy = @(Get-ScheduledTask | Where-Object {
        $_.State -ne 'Disabled' -and $_.TaskName -match '^(Camera Hub|Home Lighting|Tadiran|Switcher|Dreame (Web )?Control)'
    })
    if ($legacy.Count) { throw 'Enabled legacy startup tasks found. Review Manage.cmd doctor before enabling HomeHub startup.' }
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $launcher = Join-Path $InstallRoot 'scripts/Manage.ps1'
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" supervise -CustomInstallRoot "{1}" -CustomDataRoot "{2}"' -f $launcher,$InstallRoot,$DataRoot
    $action = New-ScheduledTaskAction -Execute $PowerShellExe -Argument $arguments
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $sid
    $principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName "HomeHub $sid" -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
}
function EnableHomeHubCameraNetwork {
    VerifyPlatform $Platform | Out-Null
    $settings = Get-Content -LiteralPath "$Platform/apps.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    $digest = $settings.go2rtc.sha256
    if ($digest -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid go2rtc pin.' }
    $engine = Join-Path $InstallRoot "tools/go2rtc/$digest/go2rtc.exe"
    if (!(Test-Path -LiteralPath $engine -PathType Leaf) -or (FileDigest $engine) -ne $digest) {
        throw 'Install and start the camera component first.'
    }
    $rule = 'HomeHub-go2rtc-private-udp-' + $digest.Substring(0,12)
    if (Get-NetFirewallRule -Name $rule -PolicyStore ActiveStore -ErrorAction SilentlyContinue) {
        Write-Output 'HomeHub private camera rule already exists.'
        return
    }
    $command = @'
$ErrorActionPreference = 'Stop'
if ((Get-FileHash -LiteralPath '@ENGINE@' -Algorithm SHA256).Hash -ne '@DIGEST@') { throw 'go2rtc verification failed.' }
New-NetFirewallRule -Name '@RULE@' -DisplayName 'HomeHub go2rtc private camera traffic' -Program '@ENGINE@' -Profile Private -Direction Inbound -Action Allow -Protocol UDP -RemoteAddress LocalSubnet | Out-Null
'@
    $command = $command.Replace('@ENGINE@', $engine.Replace("'", "''")).Replace('@DIGEST@', $digest).Replace('@RULE@', $rule)
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    $process = Start-Process -FilePath $PowerShellExe -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand',$encoded) -Verb RunAs -WindowStyle Hidden -PassThru
    if (!$process.WaitForExit(30000) -or $process.ExitCode -ne 0) { throw 'Windows did not finish adding the private camera rule.' }
    if (!(Get-NetFirewallRule -Name $rule -PolicyStore ActiveStore -ErrorAction SilentlyContinue)) { throw 'The camera rule is not active.' }
    Write-Output 'HomeHub private camera rule enabled.'
}
function InstallHomeHubShortcut {
    if ($InstallRoot -ne (Join-Path $env:LOCALAPPDATA 'Programs\HomeHub')) { return }
    $desktop = [Environment]::GetFolderPath('DesktopDirectory')
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut((Join-Path $desktop 'HomeHub.lnk'))
    $shortcut.TargetPath = Join-Path $InstallRoot 'Start.cmd'
    $shortcut.WorkingDirectory = $InstallRoot
    $shortcut.WindowStyle = 7
    $shortcut.Save()
}
