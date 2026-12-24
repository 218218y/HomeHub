# Installs the pinned ACME client in an administrator-controlled directory.
# No token is passed to this script, no task invokes HomeHub source code.
# -Gateway names the listener of the cloud configuration (gateways.local or gateways.remote)
# whose hostname gets a certificate; each hostname has its own PEM directory.
param([string]$PackageDirectory, [ValidateSet('local', 'remote')][string]$Gateway = 'local')
$ErrorActionPreference = 'Stop'
$stage = $null
$lock = $null
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run scripts\Prepare-CloudCertificate.bat as Administrator, using the same Windows account as HomeHub.' }
    if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'This pinned package is for native x64 Windows only. Use native x64 PowerShell on an x64 PC.' }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
    $raw = & $node (Join-Path $PSScriptRoot 'configure-cloud-lan.mts') --describe
    if ($LASTEXITCODE) { throw 'Cloud configuration validation failed.' }
    $config = $raw | ConvertFrom-Json
    $origin = [string]$config.gateways.$Gateway
    if (!$origin) { throw "The cloud configuration has no ""$Gateway"" gateway (config/cloud-web.local.json, gateways.$Gateway)." }
    $hostname = ([uri]$origin).DnsSafeHost
    $programFiles = [Environment]::GetFolderPath('ProgramFiles')
    $root = Join-Path $programFiles 'HomeHub-ACME'
    $client = Join-Path $root 'win-acme-2.4.1.2444'
    $state = Join-Path $root 'state'
    $certRoot = Join-Path $root 'certificates'
    $certDir = Join-Path $certRoot $hostname
    $endpoint = 'https://acme-v02.api.letsencrypt.org/'
    $assets = @(
        @{ Name = 'win-acme.v2.4.1.2444.x64.pluggable.zip'; Sha = '2faa095ea5264191a219b6935d56e59e2ef6153ab651d919e009ecfe72371630' },
        @{ Name = 'plugin.validation.dns.cloudflare.v2.4.1.2444.zip'; Sha = 'a077c43537711a795d444494c5396f9bbbbac70a252fdfe2d978483a1cdc9c10' }
    )
    function Assert-Directory($path) {
        $item = Get-Item -LiteralPath $path -Force
        if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Unsafe directory: $path" }
    }
    # A new directory under Program Files inherits administrator-only write access.
    # Restrict read access too; the leaf certificate key is readable by the selected user only.
    function Set-PrivateDirectory($path, [bool]$allowUser) {
        $acl = New-Object Security.AccessControl.DirectorySecurity
        $acl.SetAccessRuleProtection($true, $false)
        $admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
        $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
        $acl.SetOwner($admins)
        foreach ($sid in @($admins, $system)) {
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        }
        if ($allowUser) { $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity.User, 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow')) }
        Set-Acl -LiteralPath $path -AclObject $acl
    }
    function Confirm-PrivateDirectory($path, [bool]$allowUser) {
        if (!(Test-Path -LiteralPath $path)) { New-Item -ItemType Directory -Path $path | Out-Null; Set-PrivateDirectory $path $allowUser }
        Assert-Directory $path
        # Refuse reuse under a different identity or with unexpected access rules.
        $acl = Get-Acl -LiteralPath $path
        $allowed = @('S-1-5-18', 'S-1-5-32-544')
        if ($allowUser) { $allowed += $identity.User.Value }
        $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
        if (!$acl.AreAccessRulesProtected -or $owner -ne 'S-1-5-32-544') { throw "Unexpected ownership or inheritance: $path" }
        $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
        foreach ($rule in $rules) {
            if ($rule.IdentityReference.Value -notin $allowed -or $rule.AccessControlType -ne 'Allow') { throw "Unexpected permissions: $path" }
            if ($rule.IdentityReference.Value -eq $identity.User.Value -and ($rule.FileSystemRights -band (-bnot ([int][Security.AccessControl.FileSystemRights]::ReadAndExecute -bor [int][Security.AccessControl.FileSystemRights]::Synchronize)))) { throw "Unsafe user write access: $path" }
        }
        foreach ($sid in $allowed) {
            if (!($rules | Where-Object { $_.IdentityReference.Value -eq $sid })) { throw "Missing expected permissions: $path" }
        }
    }
    Write-Host "Gateway: $Gateway"
    Write-Host "Certificate hostname: $hostname"
    Write-Host "ACME provider: $endpoint"
    Write-Host "PEM export directory: $certDir"
    Write-Host 'This prepares win-acme and opens its interactive certificate wizard. No root CA or firewall changes.'
    if ((Read-Host 'Type PREPARE to continue') -cne 'PREPARE') { throw 'Cancelled.' }
    Confirm-PrivateDirectory $root $true
    $lock = [IO.File]::Open((Join-Path $root 'prepare.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    Confirm-PrivateDirectory $state $false
    Confirm-PrivateDirectory $certRoot $true
    Confirm-PrivateDirectory $certDir $true
    if (!(Test-Path -LiteralPath $client)) {
        $stage = Join-Path $root ('install-' + [guid]::NewGuid().ToString('N'))
        Confirm-PrivateDirectory $stage $false
        $payload = Join-Path $stage 'payload'
        Confirm-PrivateDirectory $payload $false
        foreach ($asset in $assets) {
            $zip = Join-Path $stage $asset.Name
            $url = 'https://github.com/win-acme/win-acme/releases/download/v2.4.1/' + $asset.Name
            if ($PackageDirectory) {
                Copy-Item -LiteralPath (Join-Path $PackageDirectory $asset.Name) -Destination $zip
            } else {
                [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
                Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
            }
            if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant() -cne $asset.Sha) { throw "SHA256 mismatch: $($asset.Name)" }
            Expand-Archive -LiteralPath $zip -DestinationPath $payload -Force
        }
        if (!(Test-Path -LiteralPath (Join-Path $payload 'wacs.exe') -PathType Leaf)) { throw 'Missing wacs.exe after verified extraction.' }
        Get-ChildItem -LiteralPath $payload -Recurse -File | Unblock-File
        # Isolate this client and its scheduled task from any other win-acme installation.
        $settings = @{ Client = @{ ClientName = 'HomeHub-ACME'; ConfigurationPath = $state }; Acme = @{ DefaultBaseUri = $endpoint }; Store = @{ PemFiles = @{ DefaultPath = $certDir } } }
        [IO.File]::WriteAllText((Join-Path $payload 'settings.json'), ($settings | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
        Move-Item -LiteralPath $payload -Destination $client
    }
    Confirm-PrivateDirectory $client $false
    $saved = Get-Content -LiteralPath (Join-Path $client 'settings.json') -Raw | ConvertFrom-Json
    if ($saved.Client.ClientName -cne 'HomeHub-ACME' -or $saved.Client.ConfigurationPath -cne $state -or $saved.Acme.DefaultBaseUri -cne $endpoint -or (Split-Path -Parent ([string]$saved.Store.PemFiles.DefaultPath)) -cne $certRoot) { throw 'Unexpected win-acme settings. Inspect existing dedicated configuration before continuing.' }
    $wacs = Join-Path $client 'wacs.exe'
    if (!(Test-Path -LiteralPath $wacs -PathType Leaf)) { throw 'ACME client installation is incomplete; repair the administrator-controlled directory first.' }
    Write-Host ''
    Write-Host 'Select M (full options), Manual input, then enter only the certificate hostname above.'
    Write-Host 'Choose DNS validation with Cloudflare, enter the scoped DNS API token directly in win-acme.'
    Write-Host 'Choose PEM encoded files, enter the PEM export directory above, no key password, no additional store, no installation steps.'
    Write-Host 'Accept the renewal task; do not select IIS or a script. See docs/cloud-certificate.md for full instructions.'
    Write-Host 'If this hostname already has a renewal, inspect it rather than creating a duplicate.'
    Push-Location $client
    try { & $wacs --baseuri $endpoint; if ($LASTEXITCODE) { throw 'win-acme exited with an error.' } } finally { Pop-Location }
    $chain = Join-Path $certDir ($hostname + '-chain.pem')
    $key = Join-Path $certDir ($hostname + '-key.pem')
    if (!(Test-Path -LiteralPath $chain -PathType Leaf) -or !(Test-Path -LiteralPath $key -PathType Leaf)) { throw 'Certificate export not found. Finish the wizard using the exact path and hostname above.' }
    # The first preparation recorded its own hostname's directory as the default; a later hostname's
    # directory is entered in the wizard, so only the shared parent is checked above.
    # Check that the task will renew through this protected executable and endpoint.
    $renewals = @(Get-ScheduledTask | Where-Object { $_.TaskPath -eq '\' -and $_.TaskName -like 'HomeHub-ACME renew (*)' })
    $healthy = @($renewals | Where-Object {
        $task = $_
        $actions = @($task.Actions)
        $task.State -ne 'Disabled' -and $task.Principal.UserId -in @('SYSTEM','NT AUTHORITY\SYSTEM','S-1-5-18') -and
            $actions.Count -eq 1 -and $actions[0].Execute.Trim('"') -ieq $wacs -and
            $actions[0].Arguments -match '^--renew\s+--baseuri\s+"?https://acme-v02\.api\.letsencrypt\.org/?"?$'
    })
    if ($healthy.Count -ne 1) { throw 'PEM files exist, but the expected enabled SYSTEM renewal task was not found. Open the dedicated win-acme wizard and (re)create its scheduled task before proceeding.' }
    Write-Host "Renewal task: $($healthy[0].TaskName)"
    Write-Host 'PEM export and renewal task found.'
    if ($Gateway -eq 'local') { Write-Host 'Run scripts\Setup-CloudLocal.bat as Administrator to validate and activate the certificate.' }
    else { Write-Host 'As the HomeHub user (not elevated), run scripts\Setup-Tailnet.bat check, then scripts\Setup-Tailnet.bat migrate (first time) or scripts\Setup-Tailnet.bat prepare --peer <device> --yes.' }
    exit 0
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    if ($stage -and (Test-Path -LiteralPath $stage)) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
    if ($lock) { $lock.Dispose() }
}
