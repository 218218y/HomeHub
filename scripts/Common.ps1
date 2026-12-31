$ErrorActionPreference = 'Stop'
$RootDirectory = Split-Path -Parent $PSScriptRoot
$InstallRoot = if ($env:HOMEHUB_INSTALL) { [IO.Path]::GetFullPath($env:HOMEHUB_INSTALL) } else { Join-Path $env:LOCALAPPDATA 'Programs\HomeHub' }
$DataRoot = if ($env:HOMEHUB_DATA) { [IO.Path]::GetFullPath($env:HOMEHUB_DATA) } else { Join-Path $env:LOCALAPPDATA 'HomeHub' }
$env:HOMEHUB_INSTALL = $InstallRoot
$env:HOMEHUB_DATA = $DataRoot
$PlatformPointer = Join-Path $InstallRoot 'platform.active'
$PlatformTransaction = Join-Path $InstallRoot 'platform.transaction'
function CurrentPlatform {
    if (!(Test-Path -LiteralPath $PlatformPointer)) { return (Join-Path $InstallRoot 'platform') }
    $key = [IO.File]::ReadAllText($PlatformPointer).Trim()
    if ($key -cnotmatch '^[a-f0-9]{32}$') { throw 'Invalid platform release pointer.' }
    return (Join-Path $InstallRoot "runtime/$key")
}
$Platform = try { CurrentPlatform } catch { Join-Path $InstallRoot 'platform' }
$Node = Join-Path $Platform 'node.exe'
$PowerShellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$env:NODE_OPTIONS = $null

function Get-HomeHubBuildTimestamp([DateTimeOffset]$Time = [DateTimeOffset]::UtcNow) {
    $Time.UtcDateTime.ToString('yyyyMMdd-HHmmss', [Globalization.CultureInfo]::InvariantCulture)
}

function ReadHomeHubRegistry {
    $path = Join-Path $RootDirectory 'config/apps.json'
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { $path = Join-Path $Platform 'apps.json' }
    if (!(Test-Path -LiteralPath $path -PathType Leaf) -and (Test-Path -LiteralPath "$RootDirectory/artifacts/platform.latest")) {
        $path = Join-Path (PackagePath 'platform') 'apps.json'
    }
    $registry = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    $ids = @($registry.apps.PSObject.Properties.Name)
    if ('hub' -cnotin $ids -or ($ids | Where-Object { $_ -cnotmatch '^[a-z][a-z0-9-]{0,31}$' -or $_ -in 'all','platform','system','constructor','prototype','go2rtc','rtsp','webrtc' })) {
        throw 'Invalid HomeHub component registry.'
    }
    $registry
}

function OpenHomeHubArtifacts([switch]$Write) {
    # Packaged distributions are immutable to the build tools and can be read-only.
    if (!(Test-Path -LiteralPath "$PSScriptRoot/Build.ps1" -PathType Leaf)) { return }
    $folder = Join-Path $RootDirectory 'artifacts'
    if (!(Test-Path -LiteralPath $folder -PathType Container)) { return }
    $path = Join-Path $folder '.access.lock'
    $deadline = [DateTime]::UtcNow.AddMinutes(16)
    do {
        try {
            if ($Write) { return [IO.File]::Open($path, 'OpenOrCreate', 'ReadWrite', 'None') }
            if (![IO.File]::Exists($path)) { [IO.File]::Open($path, 'OpenOrCreate', 'Write', 'ReadWrite').Dispose() }
            return [IO.File]::Open($path, 'Open', 'Read', 'Read')
        } catch [IO.IOException] {
            if (($_.Exception.GetBaseException().HResult -band 0xffff) -notin 32,33 -or [DateTime]::UtcNow -ge $deadline) { throw }
            Start-Sleep -Milliseconds 150
        }
    } while ($true)
}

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
function SignHomeHubExecutable([string]$Path, $Certificate, [string]$TimestampServer) {
    $options = @{ FilePath=$Path; Certificate=$Certificate; HashAlgorithm='SHA256' }
    if ($TimestampServer) { $options.TimestampServer = $TimestampServer }
    $signature = Set-AuthenticodeSignature @options
    if ($signature.Status -ne 'Valid') { throw "Signature status for $([IO.Path]::GetFileName($Path)): $($signature.Status)." }
}
function ImportHomeHubCms {
    if ($PSVersionTable.PSEdition -eq 'Core') { Add-Type -AssemblyName System.Security.Cryptography.Pkcs }
    else { Add-Type -AssemblyName System.Security }
}
function SignHomeHubDigest([string]$Path, $Certificate, [switch]$ReleaseManifest) {
    ImportHomeHubCms
    $digest = (FileDigest $Path).ToLowerInvariant()
    $payload = if ($ReleaseManifest) { "homehub-release-v1`n$digest`n" } else { "$digest`n" }
    $content = [Security.Cryptography.Pkcs.ContentInfo]::new([Text.Encoding]::ASCII.GetBytes($payload))
    $cms = [Security.Cryptography.Pkcs.SignedCms]::new($content, $true)
    $signer = [Security.Cryptography.Pkcs.CmsSigner]::new($Certificate)
    $signer.DigestAlgorithm = [Security.Cryptography.Oid]::new('2.16.840.1.101.3.4.2.1')
    $signer.IncludeOption = [Security.Cryptography.X509Certificates.X509IncludeOption]::EndCertOnly
    $cms.ComputeSignature($signer, $false)
    [IO.File]::WriteAllBytes("$Path.p7s", $cms.Encode())
}
function ConfirmHomeHubPublisher([string]$Manifest, [string]$Digest, [string]$BuildPublisher) {
    $requiresSignature = [bool]$BuildPublisher
    foreach ($file in "$Manifest.p7s", "$DataRoot/release-publisher.sha256", "$DataRoot/release-production") {
        try { [IO.File]::GetAttributes($file) | Out-Null; $requiresSignature = $true }
        catch [IO.FileNotFoundException] { continue }
        catch [IO.DirectoryNotFoundException] { continue }
    }
    if (!$requiresSignature) { return }
    if (!('DistributionTrust' -as [type])) {
        $source = Join-Path $PSScriptRoot 'DistributionTrust.cs'
        if (!(Test-Path -LiteralPath $source -PathType Leaf)) { $source = Join-Path $RootDirectory 'windows/DistributionTrust.cs' }
        ImportHomeHubCms
        $references = if ($PSVersionTable.PSEdition -eq 'Core') {
            @(Get-ChildItem -LiteralPath (Join-Path $PSHOME 'ref') -Filter '*.dll' | Select-Object -ExpandProperty FullName) +
                @([Security.Cryptography.Pkcs.SignedCms].Assembly.Location)
        } else { 'System.Security','System.Core' }
        Add-Type -Path $source -ReferencedAssemblies $references
    }
    [DistributionTrust]::VerifyRelease($Manifest, $Digest, $DataRoot, $BuildPublisher)
}
function HomeHubEnrollmentExists([string]$Path) {
    try { [IO.File]::GetAttributes($Path) | Out-Null; return $true }
    catch [IO.FileNotFoundException] { return $false }
    catch [IO.DirectoryNotFoundException] { return $false }
}
function ConfirmShadowPlatform([bool]$SupportsShadow, [bool]$SupportsEnrollment) {
    if (!$SupportsEnrollment -and ((HomeHubEnrollmentExists (Join-Path $InstallRoot 'cluster-enrollment.json')) -or
                                    (HomeHubEnrollmentExists (Join-Path $DataRoot 'state/cluster-enrollment.json')))) {
        throw 'The enrolled installation requires a Platform package with enrollment protection.'
    }
    if (!$SupportsShadow -and (HomeHubEnrollmentExists (Join-Path $DataRoot 'state/cluster-shadow.json'))) {
        throw 'The shadow installation requires a compatible Platform package.'
    }
}
function GetPlatformPackageFiles([IO.DirectoryInfo]$Root, [bool]$SupportsShadow) {
    if ($Root.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Platform path is a reparse point.' }
    $items = Get-ChildItem -LiteralPath $Root.FullName -Force
    $unexpected = $items | Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ($_.PSIsContainer -and ($_.Name -cne 'cluster' -or !$SupportsShadow)) } | Select-Object -First 1
    if ($unexpected) { throw "Unexpected platform package entry. Entry: $($unexpected.Name)" }
    $clusterFolder = $items | Where-Object PSIsContainer
    $clusterFiles = @(if ($clusterFolder) { Get-ChildItem -LiteralPath $clusterFolder.FullName -Force })
    if ($SupportsShadow -and !($clusterFiles | Where-Object Name -CEQ 'agent.mts')) { throw 'Platform shadow runtime is incomplete.' }
    if (@($clusterFiles | Where-Object { $_.PSIsContainer -or ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $_.Name -cnotmatch '^[a-z][a-z0-9-]{0,47}\.mts$' }).Count) { throw 'Unexpected platform cluster package entry.' }
    $items | Where-Object { !$_.PSIsContainer -and $_.Name -notin 'release.json','release.json.p7s' }
    $clusterFiles
}
function VerifyPlatform([string]$Path, [string]$BuildPublisher) {
    $manifestPath = Join-Path $Path 'release.json'
    $attributes = [IO.File]::GetAttributes($manifestPath)
    if ($attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Directory)) { throw 'Invalid platform manifest path.' }
    $stream = [IO.File]::OpenRead($manifestPath)
    try {
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $digest = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
        finally { $sha.Dispose() }
        ConfirmHomeHubPublisher $manifestPath $digest $BuildPublisher
        $stream.Position = 0
        $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8)
        try { $manifest = $reader.ReadToEnd() | ConvertFrom-Json }
        finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
    if ($manifest.id -ne 'platform' -or $manifest.apiVersion -ne 1 -or $manifest.buildId -cnotmatch '^[a-f0-9]{32}$') {
        throw 'Invalid platform manifest.'
    }
    $shadowVersion = $manifest.clusterShadow
    $supportsShadow = ($shadowVersion -is [int] -or $shadowVersion -is [long]) -and $shadowVersion -eq 1
    $enrollmentVersion = $manifest.clusterEnrollmentGuard
    $supportsEnrollment = $supportsShadow -and ($enrollmentVersion -is [int] -or $enrollmentVersion -is [long]) -and $enrollmentVersion -eq 1
    ConfirmShadowPlatform $supportsShadow $supportsEnrollment
    $platformRoot = Get-Item -LiteralPath $Path
    $files = @(GetPlatformPackageFiles $platformRoot $supportsShadow)
    $hashes = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach ($property in $manifest.files.PSObject.Properties) { $hashes.Add($property.Name, $property.Value) }
    if ($files.Count -ne $hashes.Count) {
        throw 'Platform package file count mismatch.'
    }
    foreach ($file in $files) {
        $relative = if ($file.DirectoryName -eq $platformRoot.FullName) { $file.Name } else { 'cluster/' + $file.Name }
        if ((FileDigest $file.FullName) -ne $hashes[$relative]) {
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
function WritePlatformRecord([string]$Path, [string]$Text) {
    $temporary = "$Path.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        $stream = [IO.FileStream]::new($temporary, 'CreateNew', 'Write', 'None', 4096, 'WriteThrough')
        try {
            $bytes = [Text.Encoding]::UTF8.GetBytes($Text)
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush($true)
        } finally { $stream.Dispose() }
        for ($attempt = 0; ; $attempt++) {
            try {
                if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) }
                else { [IO.File]::Move($temporary, $Path) }
                break
            } catch [IO.IOException] {
                if ($attempt -ge 10) { throw }
                Start-Sleep -Milliseconds 80
            }
        }
    } finally { [IO.File]::Delete($temporary) }
}
function SelectPlatform([string]$BuildId) {
    WritePlatformRecord $PlatformPointer $BuildId
    $script:Platform = CurrentPlatform
    $script:Node = Join-Path $Platform 'node.exe'
}
function NewHomeHubMutex([string]$Purpose) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $key = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($InstallRoot.TrimEnd('\').ToLowerInvariant()))).Replace('-', '')
    } finally { $sha.Dispose() }
    $name = "Global\HomeHub-$Purpose-$key"
    $security = New-Object Security.AccessControl.MutexSecurity
    $security.SetAccessRuleProtection($true, $false)
    $current = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        foreach ($sid in $current.User, [Security.Principal.SecurityIdentifier]::new('S-1-5-18')) {
            $security.AddAccessRule([Security.AccessControl.MutexAccessRule]::new($sid, 'FullControl', 'Allow'))
        }
    } finally { $current.Dispose() }
    $created = $false
    if ($PSVersionTable.PSEdition -eq 'Core') { return [Threading.MutexAcl]::Create($false, $name, [ref]$created, $security) }
    return [Threading.Mutex]::new($false, $name, [ref]$created, $security)
}
function WithPlatformLock([scriptblock]$Action) {
    $mutex = NewHomeHubMutex 'platform-install'
    $held = $false
    try {
        # The supervisor holds this lock for a moment while it retires replaced versions.
        try { $held = $mutex.WaitOne(10000) }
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
    foreach ($name in 'Common.ps1','Manage.ps1','Update.ps1') {
        if (Test-Path -LiteralPath "$PSScriptRoot/$name" -PathType Leaf) { Copy-Item -LiteralPath "$PSScriptRoot/$name" -Destination "$InstallRoot/scripts" -Force }
    }
    $trustSource = Join-Path $PSScriptRoot 'DistributionTrust.cs'
    if (!(Test-Path -LiteralPath $trustSource -PathType Leaf)) { $trustSource = Join-Path $RootDirectory 'windows/DistributionTrust.cs' }
    if ((Test-Path -LiteralPath $trustSource -PathType Leaf) -and
        [IO.Path]::GetFullPath($trustSource) -ne [IO.Path]::GetFullPath("$InstallRoot/scripts/DistributionTrust.cs")) {
        Copy-Item -LiteralPath $trustSource -Destination "$InstallRoot/scripts/DistributionTrust.cs" -Force
    }
    foreach ($name in 'Manage.cmd','Start.cmd','Update.cmd') {
        if (Test-Path -LiteralPath "$RootDirectory/$name" -PathType Leaf) { Copy-Item -LiteralPath "$RootDirectory/$name" -Destination $InstallRoot -Force }
    }
    $entry = Join-Path $Platform 'HomeHub-Entry.exe'
    $entryPending = $false
    foreach ($name in 'HomeHub.exe','HomeHub-Updater.exe') {
        $target = Join-Path $InstallRoot $name
        if (!(Test-Path -LiteralPath $entry -PathType Leaf)) {
            if (![IO.File]::Exists($target)) { Copy-Item -LiteralPath (Join-Path $Platform $name) -Destination $target }
            continue
        }
        if ([IO.File]::Exists($target) -and [Diagnostics.FileVersionInfo]::GetVersionInfo($target).FileDescription -eq 'HomeHub Entry' -and
            [Diagnostics.FileVersionInfo]::GetVersionInfo($target).FileVersion -eq [Diagnostics.FileVersionInfo]::GetVersionInfo($entry).FileVersion) { continue }
        $temporary = "$target.$([guid]::NewGuid().ToString('N')).tmp"
        try {
            [IO.File]::Copy($entry, $temporary)
            if ([IO.File]::Exists($target)) { [IO.File]::Replace($temporary, $target, [NullString]::Value) }
            else { [IO.File]::Move($temporary, $target) }
        } catch [IO.IOException] { $entryPending = $true }
        finally { [IO.File]::Delete($temporary) }
    }
    if ($entryPending) { Start-Process -FilePath $entry -ArgumentList '--refresh-entries' -WorkingDirectory $Platform -WindowStyle Hidden }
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
        [IO.File]::Delete($PlatformTransaction)
        VerifyPlatform $Platform | Out-Null
        if (Test-Path -LiteralPath "$Platform/release.json.p7s" -PathType Leaf) {
            WritePlatformRecord (Join-Path $DataRoot 'release-production') '1'
        }
        CopyLaunchers
        InvokeHomeHub 'init' | Out-Null
    }
}
function UpdatePlatform {
    WithPlatformLock {
        if (!(Test-Path -LiteralPath $PlatformPointer)) { throw 'Install a versioned HomeHub platform first.' }
        $script:Platform = CurrentPlatform
        $script:Node = Join-Path $Platform 'node.exe'
        $previous = Split-Path -Leaf $Platform
        [IO.File]::Delete($PlatformTransaction)
        $next = StagePlatform (PackagePath 'platform')
        if ($next -eq $previous) { CopyLaunchers; InstallHomeHubShortcut; InstallHomeHubRemoteDesktop; return @{ unchanged = $true; buildId = $previous } }
        $candidate = Join-Path $InstallRoot "runtime/$next"
        $metadata = Get-Content -LiteralPath "$candidate/release.json" -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($metadata.platformActivation -ne 1 -or $metadata.offlineComponentTrial -ne 1 -or
            !(Test-Path -LiteralPath "$candidate/HomeHub-Job.exe" -PathType Leaf)) {
            throw 'This Platform package does not support isolated transactional activation.'
        }
        StartHomeHubSupervisor
        $before = InvokeHomeHub 'status' | ConvertFrom-Json
        if ($before.platformBuildId -and $before.platformBuildId -ne $previous) {
            throw 'A Platform recovery is still in progress. Wait before retrying the update.'
        }
        $before.apps = @(InstalledHomeHubComponents $before.apps)
        $owner = [Diagnostics.Process]::GetCurrentProcess()
        try { $ownerStart = $owner.StartTime.ToUniversalTime().Ticks } finally { $owner.Dispose() }
        WritePlatformRecord $PlatformTransaction (@{ format=1; previous=$previous; candidate=$next; started=[DateTime]::UtcNow.ToString('o') } | ConvertTo-Json -Compress)
        $trial = $null
        $committed = $false
        $restartPending = $false
        try {
            InvokeHomeHub 'shutdown' | Out-Null
            InvokeHomeHub 'wait-exit' | Out-Null
            # A shadow transition can finish between staging and shutdown. The transaction
            # blocks new transitions while the stopped supervisor's durable marker is checked.
            VerifyPlatform $candidate | Out-Null
            $trial = Start-Process -FilePath "$candidate/HomeHub.exe" -ArgumentList @('--trial',[string]$PID,[string]$ownerStart) `
                -WorkingDirectory $candidate -WindowStyle Hidden -PassThru
            WaitHomeHubComponents $candidate $next $before $trial -Offline
            SelectPlatform $next
            $committed = $true
            try { WaitHomeHubComponents $candidate $next $before $trial }
            catch { $restartPending = $true; Write-Warning 'Platform was committed. One or more services are still resuming.' }
        } finally {
            try {
                if (!$committed -and $trial -and !$trial.HasExited) {
                    try { InvokeHomeHub 'shutdown' -Runtime $candidate | Out-Null; InvokeHomeHub 'wait-exit' -Runtime $candidate | Out-Null }
                    catch { Write-Warning ('The Platform trial did not confirm its stop. ' + $_.Exception.Message) }
                    if (!$trial.WaitForExit(5000)) { throw 'The Platform trial is still stopping. It will exit when this updater closes.' }
                }
            } finally {
                if ($trial) { $trial.Dispose() }
                [IO.File]::Delete($PlatformTransaction)
            }
            if (!$committed) { StartHomeHubSupervisor }
        }
        CopyLaunchers
        InstallHomeHubShortcut
        InstallHomeHubRemoteDesktop
        return @{ buildId = $next; previous = $previous; restartPending = $restartPending }
    }
}
# A component whose files are missing cannot run under any Platform. It says nothing about the
# candidate, so it is reported and left out instead of blocking every Platform update.
function InstalledHomeHubComponents($Apps) {
    foreach ($app in $Apps) {
        # Status has an intent from the retained state, and a version only while its files are there.
        if ($app.active -or !$app.desired) { $app; continue }
        Write-Warning "The files of $($app.id) are missing. Run Install.cmd -Component $($app.id) to restore it."
    }
}
function WaitHomeHubComponents([string]$Runtime, [string]$Build, $Before, [Diagnostics.Process]$Trial, [switch]$Offline) {
    $deadline = [DateTime]::UtcNow.AddSeconds(80)
    $ready = 0
    do {
        if ($Trial.HasExited) { throw 'The candidate Platform stopped during verification.' }
        $status = try { InvokeHomeHub 'status' -Runtime $Runtime | ConvertFrom-Json } catch { $null }
        $failed = @($status.apps | Where-Object { $_.trialVerification -eq 'failed' -and $Before.apps.id -contains $_.id })
        if ($Offline -and $failed.Count) {
            throw ('A component failed isolated verification under the new Platform: ' + ($failed.id -join ', '))
        }
        $pending = @($Before.apps | Where-Object { $_.desired } | Where-Object {
            $prior = $_
            $actual = $status.apps | Where-Object id -eq $prior.id
            !$actual -or $actual.desired -ne $prior.desired -or $actual.active.buildId -ne $prior.active.buildId -or
                ($Offline -and $actual.trialVerification -ne 'verified') -or
                (!$Offline -and $prior.desired -eq 'running' -and $actual.status -ne 'ready' -and
                    !($prior.id -eq 'camera' -and $actual.status -eq 'degraded' -and $actual.readiness -eq $true))
        })
        if ($status.platformBuildId -eq $Build -and $status.platformTrial -eq [bool]$Offline -and !$pending.Count -and
            ($Before.cluster.mode -ne 'shadow' -or $status.cluster.mode -eq 'shadow') -and
            (!($Before.lan.enabled -or $status.lan.enabled) -or $status.lan.listening)) {
            if (++$ready -ge 3) { return }
        } else { $ready = 0 }
        Start-Sleep -Milliseconds 600
    } while ([DateTime]::UtcNow -lt $deadline)
    throw ('Candidate Platform did not pass verification. Pending: ' + ($pending.id -join ', '))
}
function StopExistingHomeHub([string]$Runtime) {
    $running = $false
    if ($Runtime) {
        try { InvokeHomeHub 'ping' -Runtime $Runtime | Out-Null; $running = $true } catch { $running = $false }
        if ($running) {
            InvokeHomeHub 'shutdown' -Runtime $Runtime | Out-Null
            InvokeHomeHub 'wait-exit' -Runtime $Runtime | Out-Null
        }
    }
    $mutex = NewHomeHubMutex 'job'
    try {
        try { $stopped = $mutex.WaitOne(15000) } catch [Threading.AbandonedMutexException] { $stopped = $true }
        if (!$stopped) { throw 'The HomeHub process tree is still running. Close it before continuing.' }
        $mutex.ReleaseMutex()
    } finally { $mutex.Dispose() }
}
function InvokeHomeHub([string]$Verb, [string[]]$Arguments = @(), [string]$Runtime = $Platform, [securestring]$InputSecret, [securestring[]]$InputSecrets) {
    $executable = Join-Path $Runtime 'node.exe'
    if (!(Test-Path -LiteralPath $executable)) { throw 'HomeHub platform is missing. Run Install.cmd.' }
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $executable
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.RedirectStandardInput = ($null -ne $InputSecret -or ($null -ne $InputSecrets -and $InputSecrets.Length -gt 0))
    if ($info.RedirectStandardInput -and $info.PSObject.Properties['StandardInputEncoding']) { $info.StandardInputEncoding = [Text.UTF8Encoding]::new($false) }
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $items = @('--no-warnings', (Join-Path $Runtime 'cli.mjs'), $Verb)
    if ($null -ne $Arguments) { $items += $Arguments }
    $info.Arguments = ($items | ForEach-Object {
        '"' + [regex]::Replace($_, '(\\*)("|$)', {
            param($match)
            ('\' * ($match.Groups[1].Length * 2 + $match.Groups[2].Length)) + $match.Groups[2].Value
        }) + '"'
    }) -join ' '
    $process = [Diagnostics.Process]::Start($info)
    try {
        $output = $process.StandardOutput.ReadToEndAsync()
        $errors = $process.StandardError.ReadToEndAsync()
        if ($info.RedirectStandardInput) {
            $plain = if ($InputSecret) { [Net.NetworkCredential]::new('', $InputSecret).Password }
                else { ConvertTo-Json -Compress -InputObject @($InputSecrets | ForEach-Object { [Net.NetworkCredential]::new('', $_).Password }) }
            $bytes = [Text.Encoding]::UTF8.GetBytes($plain)
            try { $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length) }
            finally { [Array]::Clear($bytes, 0, $bytes.Length); $plain = $null; $process.StandardInput.Close() }
        }
        $process.WaitForExit()
        if ($process.ExitCode) { throw ("HomeHub $Verb failed. " + $errors.Result.Trim()) }
        $output.Result.TrimEnd()
    } finally { $process.Dispose() }
}
function StartHomeHubSupervisor {
    if (!(Test-Path -LiteralPath $Node)) { throw 'HomeHub platform is missing. Run Install.cmd.' }
    try { InvokeHomeHub 'ping' | Out-Null; return }
    catch { Write-Verbose 'HomeHub is not running yet.' }
    $launcher = Join-Path $Platform 'HomeHub.exe'
    if (Test-Path -LiteralPath $launcher) {
        $watcher = Start-Process -FilePath $launcher -ArgumentList '--supervise' -WorkingDirectory $Platform -WindowStyle Hidden -PassThru
    } else {
        $watch = Join-Path $Platform 'Watch.ps1'
        $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -InstallRoot "{1}" -DataRoot "{2}"' -f $watch,$InstallRoot,$DataRoot
        $watcher = Start-Process -FilePath $PowerShellExe -ArgumentList $arguments -WorkingDirectory $Platform -WindowStyle Hidden -PassThru
    }
    # Windows PowerShell reports the exit code only when the handle was opened before the exit.
    $null = $watcher.Handle
    try { InvokeHomeHub 'wait' | Out-Null }
    catch {
        $state = if ($watcher.HasExited) { "exited with code $($watcher.ExitCode)" } else { 'is still running' }
        $events = try { @(Get-Content -LiteralPath (Join-Path $DataRoot 'host.log') -Tail 5 -ErrorAction Stop) -join '; ' } catch { 'none' }
        throw "$($_.Exception.Message) The HomeHub host $state. Last host events: $events"
    } finally { $watcher.Dispose() }
}
function TestHomeHubStartupConflicts {
    $legacy = @(Get-ScheduledTask | Where-Object {
        $_.State -ne 'Disabled' -and $_.TaskName -match '^(Camera Hub|Home Lighting|Tadiran|Switcher|Dreame (Web )?Control)'
    })
    if ($legacy.Count) { throw 'Enabled legacy startup tasks found. Review Manage.cmd doctor before enabling HomeHub startup.' }
    $legacyServices = @(Get-Service -Name 'TadiranClimate','HomeLighting' -ErrorAction SilentlyContinue |
        Where-Object { $_.Status -ne 'Stopped' -or $_.StartType -eq 'Automatic' })
    if ($legacyServices.Count) { throw 'Legacy device services are running or set to automatic. Review Manage.cmd doctor.' }
}
function GetHomeHubStartupTask {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Get-ScheduledTask -TaskName "HomeHub $sid" -TaskPath '\' -ErrorAction SilentlyContinue
}
function GetHomeHubStartupAssessment($Task) {
    if (!$Task) { return @{ mode = 'disabled'; state = 'Missing'; bootConfigurationVerified = $false; issues = @() } }
    $state = [string]$Task.State
    if ($state -eq 'Disabled' -or $Task.Settings.Enabled -eq $false) {
        return @{ mode = 'disabled'; state = $state; bootConfigurationVerified = $false; issues = @() }
    }
    $triggers = @($Task.Triggers)
    $logonType = [string]$Task.Principal.LogonType
    if ($logonType -eq 'Interactive' -and $triggers.Count -eq 1 -and
        $triggers[0].CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and $triggers[0].Enabled -ne $false) {
        return @{ mode = 'personal'; state = $state; bootConfigurationVerified = $false; issues = @() }
    }
    $issues = [Collections.Generic.List[string]]::new()
    if ($logonType -ne 'Password' -or [string]$Task.Principal.RunLevel -ne 'Limited') { $issues.Add('principalMode') }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $user = [string]$Task.Principal.UserId
    if ($user -ne $identity.User.Value -and $user -ne $identity.Name) {
        $taskSid = try { [Security.Principal.NTAccount]::new($user).Translate([Security.Principal.SecurityIdentifier]).Value } catch { $null }
        if ($taskSid -ne $identity.User.Value) { $issues.Add('principalIdentity') }
    }
    $delay = if ($triggers.Count -eq 1) {
        try { [Xml.XmlConvert]::ToTimeSpan([string]$triggers[0].Delay) } catch { $null }
    }
    if ($triggers.Count -ne 1 -or $triggers[0].CimClass.CimClassName -ne 'MSFT_TaskBootTrigger' -or
        $triggers[0].Enabled -eq $false -or $delay -ne [TimeSpan]::FromSeconds(30)) { $issues.Add('bootTrigger') }
    $actions = @($Task.Actions)
    $launcher = Join-Path $InstallRoot 'HomeHub.exe'
    $arguments = '--supervise "{0}" "{1}"' -f $InstallRoot,$DataRoot
    if ($actions.Count -ne 1 -or $actions[0].CimClass.CimClassName -ne 'MSFT_TaskExecAction' -or
        $actions[0].Execute -ne $launcher -or $actions[0].Arguments -ne $arguments -or
        $actions[0].WorkingDirectory -ne $InstallRoot -or !(Test-Path -LiteralPath $launcher -PathType Leaf)) {
        $issues.Add('launcherAction')
    }
    $limit = try { [Xml.XmlConvert]::ToTimeSpan([string]$Task.Settings.ExecutionTimeLimit) } catch { $null }
    if ($limit -ne [TimeSpan]::Zero -or [string]$Task.Settings.MultipleInstances -ne 'IgnoreNew' -or
        $Task.Settings.DisallowStartIfOnBatteries -ne $false -or $Task.Settings.StopIfGoingOnBatteries -ne $false -or
        $Task.Settings.StartWhenAvailable -ne $true) { $issues.Add('taskSettings') }
    return @{ mode = if ($issues.Count) { 'invalid' } else { 'boot' }; state = $state
        bootConfigurationVerified = $issues.Count -eq 0; issues = $issues.ToArray() }
}
function NewHomeHubStartupDefinition([ValidateSet('personal','boot')][string]$Mode, [string]$Sid) {
    $launcher = Join-Path $InstallRoot 'scripts/Manage.ps1'
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" supervise -CustomInstallRoot "{1}" -CustomDataRoot "{2}"' -f $launcher,$InstallRoot,$DataRoot
    $native = Join-Path $InstallRoot 'HomeHub.exe'
    if (Test-Path -LiteralPath $native) {
        $action = New-ScheduledTaskAction -Execute $native -Argument ('--supervise "{0}" "{1}"' -f $InstallRoot,$DataRoot) -WorkingDirectory $InstallRoot
    } else { $action = New-ScheduledTaskAction -Execute $PowerShellExe -Argument $arguments }
    if ($Mode -eq 'boot') {
        if (!(Test-Path -LiteralPath $native -PathType Leaf)) { throw 'Install the current HomeHub launcher before enabling boot startup.' }
        $trigger = New-ScheduledTaskTrigger -AtStartup
        $trigger.Delay = 'PT30S'
        $principal = New-ScheduledTaskPrincipal -UserId $Sid -LogonType Password -RunLevel Limited
    } else {
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $Sid
        $principal = New-ScheduledTaskPrincipal -UserId $Sid -LogonType Interactive -RunLevel Limited
    }
    $options = @{ MultipleInstances='IgnoreNew'; ExecutionTimeLimit=[TimeSpan]::Zero; RestartCount=3
        RestartInterval=(New-TimeSpan -Minutes 1); AllowStartIfOnBatteries=$true; DontStopIfGoingOnBatteries=$true
        StartWhenAvailable=$true }
    $settings = New-ScheduledTaskSettingsSet @options
    New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings
}
function EnableHomeHubStartup([switch]$ReplaceBoot) {
    TestHomeHubStartupConflicts
    $task = GetHomeHubStartupTask
    if (!$ReplaceBoot -and $task -and [string]$task.Principal.LogonType -eq 'Password') {
        if ($task.State -eq 'Disabled') { Enable-ScheduledTask -InputObject $task | Out-Null }
        return
    }
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Register-ScheduledTask -TaskName "HomeHub $sid" -TaskPath '\' -InputObject (NewHomeHubStartupDefinition personal $sid) -Force | Out-Null
}
function EnableHomeHubBootStartup {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this command in a Windows PowerShell window opened as Administrator under the same HomeHub Windows account.'
    }
    if ($InstallRoot -ne (Join-Path $env:LOCALAPPDATA 'Programs\HomeHub') -or $DataRoot -ne (Join-Path $env:LOCALAPPDATA 'HomeHub')) {
        throw 'Boot startup requires the standard installation path for the current Windows account.'
    }
    TestHomeHubStartupConflicts
    VerifyPlatform $Platform | Out-Null
    $definition = NewHomeHubStartupDefinition boot $identity.User.Value
    $credential = Get-Credential -UserName $identity.Name -Message 'Enter the Windows account password to start HomeHub before sign-in.'
    if (!$credential -or $credential.UserName -ne $identity.Name) { throw 'Use the Windows account that owns this HomeHub installation.' }
    try {
        $options = @{ TaskName="HomeHub $($identity.User.Value)"; TaskPath='\'; InputObject=$definition
            User=$identity.Name; Password=$credential.GetNetworkCredential().Password; Force=$true }
        Register-ScheduledTask @options | Out-Null
    } finally {
        if ($options) { $options.Remove('Password') }
        $credential.Password.Dispose()
    }
    $task = GetHomeHubStartupTask
    $assessment = GetHomeHubStartupAssessment $task
    if (!$assessment.bootConfigurationVerified) {
        if ($task) { Disable-ScheduledTask -InputObject $task | Out-Null }
        throw ('Windows did not apply the expected HomeHub boot startup settings. Check server-startup status. ' +
            ($assessment.issues -join ', '))
    }
}
function EnableHomeHubCameraNetwork {
    VerifyPlatform $Platform | Out-Null
    $settings = Get-Content -LiteralPath "$Platform/apps.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    $stateFile = Join-Path $DataRoot 'state/camera.json'
    if (!(Test-Path -LiteralPath $stateFile -PathType Leaf)) { throw 'Install and start the camera component first.' }
    $buildId = (Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json).active.buildId
    if ($buildId -cnotmatch '^[a-f0-9]{32}$') { throw 'Invalid Camera build ID.' }
    $releaseDirectory = Join-Path $InstallRoot "releases/camera/$buildId"
    & $Node --no-warnings "$Platform/verify-package.mjs" $releaseDirectory camera | Out-Null
    if ($LASTEXITCODE) { throw 'Camera package verification failed.' }
    $digest = (FileDigest (Join-Path $releaseDirectory 'go2rtc.exe')).ToLowerInvariant()
    $pins = @($settings.go2rtc.sha256) + @($settings.go2rtc.compatible | ForEach-Object sha256)
    if ($digest -cnotmatch '^[a-f0-9]{64}$' -or $digest -cnotin $pins) { throw 'The active Camera package does not contain a pinned go2rtc executable.' }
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
function EnableHomeHubSwitcherNetwork([string]$ReleaseDirectory) {
    VerifyPlatform $Platform | Out-Null
    if (!$ReleaseDirectory) {
        $stateFile = Join-Path $DataRoot 'state/switcher.json'
        if (!(Test-Path -LiteralPath $stateFile -PathType Leaf)) { throw 'Install the Switcher component first.' }
        $buildId = (Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json).active.buildId
        if ($buildId -cnotmatch '^[a-f0-9]{32}$') { throw 'Invalid Switcher build ID.' }
        $ReleaseDirectory = Join-Path $InstallRoot "releases/switcher/$buildId"
    }
    & $Node --no-warnings "$Platform/verify-package.mjs" $ReleaseDirectory switcher | Out-Null
    if ($LASTEXITCODE) { throw 'Switcher package verification failed.' }
    $program = Join-Path $InstallRoot 'tools\switcher\current\SwitcherLocal.exe'
    $ports = @('10002','10003','20002','20003')
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $digest = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($program.ToLowerInvariant()))).Replace('-', '')
    } finally { $sha.Dispose() }
    $name = 'HomeHub-Switcher-Private-Udp-' + $digest.Substring(0, 16)
    $rule = Get-NetFirewallRule -Name $name -PolicyStore ActiveStore -ErrorAction SilentlyContinue
    if (!$rule) {
        $command = @'
$ErrorActionPreference = 'Stop'
New-NetFirewallRule -Name '@NAME@' -DisplayName 'HomeHub Switcher discovery (Private LAN)' -Direction Inbound -Action Allow -Enabled True -Program '@PROGRAM@' -Profile Private -Protocol UDP -LocalPort @PORTS@ -RemoteAddress LocalSubnet -EdgeTraversalPolicy Block | Out-Null
'@
        $command = $command.Replace('@NAME@', $name).Replace('@PROGRAM@', $program.Replace("'", "''")).Replace('@PORTS@', ($ports -join ','))
        $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
        if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            & ([scriptblock]::Create($command))
        } else {
            $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
            $process = Start-Process -FilePath $PowerShellExe -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand',$encoded) -Verb RunAs -WindowStyle Hidden -PassThru
            if (!$process.WaitForExit(60000) -or $process.ExitCode -ne 0) { throw 'Windows did not add the Switcher rule.' }
        }
        $rule = Get-NetFirewallRule -Name $name -PolicyStore ActiveStore -ErrorAction SilentlyContinue
    }
    if (@($rule | Where-Object { $_ -and $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and
        $_.Action -eq 'Allow' -and $_.Profile -eq 'Private' -and $_.EdgeTraversalPolicy -eq 'Block' }).Count -ne 1) {
        throw 'The Switcher rule is missing or has unexpected settings.'
    }
    $appFilter = $rule | Get-NetFirewallApplicationFilter
    $portFilter = $rule | Get-NetFirewallPortFilter
    $addressFilter = $rule | Get-NetFirewallAddressFilter
    if ($appFilter.Program -ne $program -or $portFilter.Protocol -ne 'UDP' -or
        (Compare-Object $ports @($portFilter.LocalPort)) -or ($addressFilter.RemoteAddress -join ',') -ne 'LocalSubnet') {
        throw 'The Switcher rule does not match the managed executable and discovery ports.'
    }
    Write-Output 'HomeHub Switcher private LAN rule is active.'
}
# The link that the home page opens for the screen of the home computer (platform/remote-desktop.mjs).
$RemoteDesktopLink = 'HKCU:\Software\Classes\homehub-remote-desktop'
function RegisterHomeHubRemoteDesktop([string]$Key, [string]$Computer) {
    if ($Computer -notmatch '\A[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?\z') { throw 'Invalid home computer name.' }
    # Any page may ask Windows to open a link. Without %1, nothing it writes there reaches the command.
    $command = '"{0}" /v:{1}:3389' -f (Join-Path $env:SystemRoot 'System32\mstsc.exe'), $Computer
    New-Item -Path "$Key\shell\open\command" -Value $command -Force | Out-Null
    Set-Item -LiteralPath $Key -Value 'URL:HomeHub remote desktop'
    Set-ItemProperty -LiteralPath $Key -Name 'URL Protocol' -Value ''
}
function InstallHomeHubRemoteDesktop {
    if ($InstallRoot -ne (Join-Path $env:LOCALAPPDATA 'Programs\HomeHub')) { return }
    $settings = Get-Content -LiteralPath (Join-Path $Platform 'home.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    # A Platform from before this link names no home computer.
    if ($settings.PSObject.Properties['homeComputer']) { RegisterHomeHubRemoteDesktop $RemoteDesktopLink $settings.homeComputer }
}
# The desktop comes first. Pinning a shortcut to Start or to the taskbar leaves a copy of it in the others.
function HomeHubShortcutFolders {
    [Environment]::GetFolderPath('DesktopDirectory')
    [Environment]::GetFolderPath('Programs')
    Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'
}
function HomeHubShortcuts([string[]]$Folders) {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($folder in $Folders) {
        foreach ($file in @(Get-ChildItem -LiteralPath $folder -Filter '*.lnk' -File -ErrorAction SilentlyContinue)) {
            # A damaged shortcut of another program is not ours to report.
            $shortcut = try { $shell.CreateShortcut($file.FullName) } catch { continue }
            if ($shortcut.TargetPath -in "$InstallRoot\HomeHub.exe","$InstallRoot\Start.cmd") { $shortcut }
        }
    }
}
function WriteHomeHubShortcuts([string[]]$Folders) {
    $program = Join-Path $InstallRoot 'HomeHub.exe'
    # The program stays in its place. The folder of a version is removed after an update, and an icon
    # that was taken from there disappears.
    $icon = "$program,0"
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $Folders[0] 'HomeHub.lnk'))
    $shortcut.TargetPath = $program
    $shortcut.IconLocation = $icon
    $shortcut.WorkingDirectory = $InstallRoot
    $shortcut.WindowStyle = 1
    $shortcut.Save()
    foreach ($copy in HomeHubShortcuts $Folders) {
        if (!$copy.IconLocation.StartsWith("$InstallRoot\runtime\", [StringComparison]::OrdinalIgnoreCase)) { continue }
        $copy.IconLocation = $icon
        $copy.Save()
    }
}
function InstallHomeHubShortcut {
    if ($InstallRoot -ne (Join-Path $env:LOCALAPPDATA 'Programs\HomeHub')) { return }
    WriteHomeHubShortcuts (HomeHubShortcutFolders)
}
