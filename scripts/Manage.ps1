[CmdletBinding(PositionalBinding=$false)]
param(
    [Parameter(Position=0)][string]$Operation = 'status',
    [string]$CustomInstallRoot,
    [string]$CustomDataRoot,
    [Parameter(ValueFromRemainingArguments)][string[]]$Arguments
)
if ($CustomInstallRoot) { $env:HOMEHUB_INSTALL = $CustomInstallRoot }
if ($CustomDataRoot) { $env:HOMEHUB_DATA = $CustomDataRoot }
. "$PSScriptRoot/Common.ps1"

if ($Operation -in 'cluster-dreame-stage','cluster-dreame-sync') {
    if ($Operation -eq 'cluster-dreame-sync' -and @($Arguments).Count -ne 7) {
        throw 'Use cluster-dreame-sync PROJECT HOME_UUID PUBLISHABLE_KEY SHARED_DEVICE_UUID LOCAL_DEVICE_UUID FLOOR pull|edit.'
    }
    if ($Operation -eq 'cluster-dreame-stage' -and @($Arguments).Count -ne 9) {
        throw 'Use cluster-dreame-stage PROJECT HOME_UUID DEVICE_UUID FLOOR SHORTCUT_UUID REVISION SOURCE SHA256 STAGED_FILE.'
    }
    $secret = Read-Host 'Dreame sync key' -AsSecureString
    try { InvokeHomeHub $Operation $Arguments -InputSecret $secret }
    finally { $secret.Dispose() }
    return
}

if ($Operation -eq 'cluster-owner') {
    $action = $Arguments[0]
    $expected = switch ($action) {
        'list' { 5 } 'revoke' { 6 } 'approve' { 7 } 'import' { 7 }
        'definitions-view' { 6 } 'definitions-apply' { 7 }
        'dreame-view' { 7 } 'dreame-push' { 7 }
        'dreame-writer' { 9 } 'dreame-pass-writer' { 9 } 'dreame-replica-writer' { 9 }
        'dreame-lan-node' { 8 }
        'dreame-cloud-pilot-node' { 7; 8 }
        'dreame-history-node' { 8 }
        'dreame-history-order' { 7..14 }
        'enroll-mfa' { 5 } 'verify-mfa' { 6 } 'cancel-mfa' { 6 }
        'lighting-review-queue' { 5 } 'lighting-review' { 7 } 'lighting-bind' { 8 } 'lighting-unbind' { 7 }
        'lighting-order' { 5; 6; 7; 8 }
        default { 0 }
    }
    if (!$expected -or @($Arguments).Count -notin $expected) {
        throw 'Invalid cluster-owner command or arguments. See the cluster pilot guide.'
    }
    $secrets = @()
    try {
        $secrets += Read-Host 'Supabase owner password' -AsSecureString
        if ($action -notin 'enroll-mfa','cancel-mfa') { $secrets += Read-Host 'Owner authenticator code' -AsSecureString }
        if ($action -eq 'approve') { $secrets += Read-Host 'Pairing code from the node' -AsSecureString }
        if ($action -in 'dreame-view','dreame-push') { $secrets += Read-Host 'Dreame sync key' -AsSecureString }
        InvokeHomeHub $Operation $Arguments -InputSecrets $secrets
    } finally { foreach ($secret in $secrets) { $secret.Dispose() } }
    return
}

if ($Operation -in 'cluster-shadow','cluster-pair','cluster-status','cluster-sign-out','cluster-pause','cluster-resume','cluster-observe','cluster-plan','cluster-power-preflight','cluster-lighting-pilot','cluster-dreame-handoff','cluster-dreame-sync-mode','cluster-dreame-cloud-pilot','cluster-dreame-run') {
    if ($Operation -eq 'cluster-pair') {
        if (@($Arguments).Count -ne 1) { throw 'Use cluster-pair EMAIL.' }
        $secret = Read-Host 'Supabase node password' -AsSecureString
        try { InvokeHomeHub $Operation $Arguments -InputSecret $secret }
        finally { $secret.Dispose() }
    } else { InvokeHomeHub $Operation $Arguments }
    return
}

if ($Operation -in 'backup-export','backup-import','transfer-export','transfer-import') {
    $expected = if ($Operation -in 'backup-export','transfer-export') { 2 } else { 1 }
    if (@($Arguments).Count -ne $expected) { throw 'Use backup-export ID DESTINATION, backup-import ARCHIVE, transfer-export COMPONENT DESTINATION or transfer-import ARCHIVE.' }
    $manifest = Get-Content -LiteralPath "$Platform/release.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.encryptedBackups -ne 1) { throw 'Update Platform before exporting or importing encrypted backups.' }
    if ($Operation -like 'transfer-*' -and $manifest.deviceTransfers -ne 1) { throw 'Update Platform before transferring devices.' }
    $secret = Read-Host 'Backup passphrase (at least 16 UTF-8 bytes)' -AsSecureString
    try {
        if ($Operation -in 'backup-export','transfer-export') {
            $repeat = Read-Host 'Confirm backup passphrase' -AsSecureString
            try {
                if ([Net.NetworkCredential]::new('', $secret).Password -cne [Net.NetworkCredential]::new('', $repeat).Password) {
                    throw 'Backup passphrases do not match.'
                }
            } finally { $repeat.Dispose() }
        }
        if ($Operation -eq 'transfer-export') {
            if ($Arguments[0] -cnotmatch '^(all|camera|dreame|climate|lighting|switcher|aircare)$') { throw 'Unknown device component.' }
            $destination = (Get-Item -LiteralPath $Arguments[1] -ErrorAction Stop)
            if (!$destination.PSIsContainer -or $destination.PSProvider.Name -ne 'FileSystem') { throw 'Select an existing file-system directory.' }
            StartHomeHubSupervisor
            $snapshot = InvokeHomeHub 'transfer-create' @($Arguments[0]) | ConvertFrom-Json
            InvokeHomeHub 'backup-export' @($snapshot.id, $destination.FullName) -InputSecret $secret
        } elseif ($Operation -eq 'transfer-import') {
            $archive = (Get-Item -LiteralPath $Arguments[0] -ErrorAction Stop)
            if ($archive.PSIsContainer -or $archive.PSProvider.Name -ne 'FileSystem') { throw 'Select a transfer archive.' }
            $snapshot = InvokeHomeHub 'transfer-import' @($archive.FullName) -InputSecret $secret | ConvertFrom-Json
            $snapshot | ConvertTo-Json -Depth 5
            # Import itself does not modify the active installation. Applying requires explicit approval.
            Write-Host ('Components: ' + ($snapshot.apps -join ', '))
            Write-Host 'Applying REPLACES the selected component data, disables local schedules and leaves the components stopped. Existing data is backed up first.'
            if ((Read-Host 'Enter APPLY to apply all, or press Enter to keep the imported file for later') -ceq 'APPLY') {
                StartHomeHubSupervisor
                InvokeHomeHub 'transfer-apply' @('all', $snapshot.id, 'replace')
            } else { Write-Host ('Apply later: Manage.cmd transfer-apply COMPONENT ' + $snapshot.id + ' replace') }
        } else { InvokeHomeHub $Operation $Arguments -InputSecret $secret }
    } finally { $secret.Dispose() }
    return
}

if ($Operation -eq 'doctor') {
    if (Test-Path -LiteralPath $Node) { InvokeHomeHub 'doctor'; return }
    $sourcePlatform = Join-Path $RootDirectory 'platform'
    if (!(Test-Path -LiteralPath "$sourcePlatform/cli.mjs")) { throw 'Install HomeHub to use the offline Doctor.' }
    $env:HOMEHUB_REGISTRY = Join-Path $RootDirectory 'config/apps.json'
    & (Get-Command node.exe).Source --no-warnings "$sourcePlatform/cli.mjs" doctor
    exit $LASTEXITCODE
}
if ($Operation -eq 'autostart') {
    if (!(Test-Path -LiteralPath $Node)) { throw 'Run Install.cmd first.' }
    if ($Arguments -eq 'on') { EnableHomeHubStartup }
    elseif ($Arguments -eq 'off') {
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        Disable-ScheduledTask -TaskName "HomeHub $sid" | Out-Null
    } else { throw 'Use autostart on or autostart off.' }
    return
}
if ($Operation -eq 'server-startup') {
    if ($Arguments -eq 'on') { EnableHomeHubBootStartup; return }
    if ($Arguments -eq 'personal') { EnableHomeHubStartup -ReplaceBoot; return }
    if ($Arguments -ne 'status') { throw 'Use server-startup status, on, or personal.' }
    GetHomeHubStartupAssessment (GetHomeHubStartupTask) | ConvertTo-Json -Compress
    return
}
if ($Operation -eq 'camera-network') { EnableHomeHubCameraNetwork; return }
if ($Operation -eq 'switcher-network') { EnableHomeHubSwitcherNetwork; return }
if ($Operation -eq 'open') {
    # Start.cmd is the desktop shortcut: the same launcher starts HomeHub, chooses the address,
    # checks the site and opens it. Only the launcher is awaited, not the supervisor or browser it starts.
    $launcher = @((Join-Path $InstallRoot 'HomeHub.exe'), (Join-Path $Platform 'HomeHub.exe')) |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (!$launcher) { throw 'HomeHub platform is missing. Run Install.cmd.' }
    $info = New-Object Diagnostics.ProcessStartInfo $launcher
    $info.UseShellExecute = $false
    $info.WorkingDirectory = Split-Path -Parent $launcher
    $process = [Diagnostics.Process]::Start($info)
    try {
        $process.WaitForExit()
        if ($process.ExitCode) { exit $process.ExitCode }
    } finally { $process.Dispose() }
    return
}
if ($Operation -eq 'open-target') {
    $pin = @($Arguments | Where-Object { $null -ne $_ })
    if ($pin.Count -gt 1 -or ($pin.Count -eq 1 -and $pin[0] -cnotin 'local','site','auto')) { throw 'Use open-target, or open-target local, site or auto.' }
    StartHomeHubSupervisor
    if ($pin.Count) { InvokeHomeHub 'open-target-pin' $pin } else { InvokeHomeHub 'open-target' }
    return
}
if ($Operation -eq 'supervise') {
    if (!(Test-Path -LiteralPath $Node)) { throw 'Run Install.cmd first.' }
    & (Join-Path $Platform 'Watch.ps1') -InstallRoot $InstallRoot -DataRoot $DataRoot
    exit $LASTEXITCODE
}
if ($Operation -eq 'events') { InvokeHomeHub 'events-offline'; return }
if ($Operation -eq 'process-events') { InvokeHomeHub 'process-events'; return }
if ($Operation -eq 'faults') { InvokeHomeHub 'faults'; return }
if ($Operation -eq 'shutdown') { InvokeHomeHub 'shutdown'; return }
if ($Operation -eq 'migrate') {
    if ($Arguments.Length -lt 1) { throw 'Use migrate COMPONENT [DATA_DIRECTORY] [GO2RTC_YAML].' }
    $component = $Arguments[0]
    if ($component -cnotmatch '^(camera|dreame|climate|lighting|switcher)$') { throw 'Unknown migration component.' }
    $lock = OpenHomeHubArtifacts
    try {
        $package = PackagePath $component
        $items = @($component, $package)
        if ($Arguments.Length -gt 1) { $items += @($Arguments | Select-Object -Skip 1) }
        InstallPlatform
        StartHomeHubSupervisor
        InvokeHomeHub 'migrate' $items
    } finally { if ($lock) { $lock.Dispose() } }
    return
}
StartHomeHubSupervisor
InvokeHomeHub $Operation $Arguments
