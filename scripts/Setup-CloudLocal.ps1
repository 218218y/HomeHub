# Run as Administrator under the same Windows user that runs HomeHub.
param([switch]$UseExistingPem)
$ErrorActionPreference = 'Stop'
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Right-click scripts\Setup-CloudLocal.bat and Run as administrator using the SAME Windows account as HomeHub.'
    }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
    $configure = Join-Path $PSScriptRoot 'configure-cloud-lan.mts'
    $raw = & $node $configure --describe
    if ($LASTEXITCODE) { throw 'Cloud configuration validation failed.' }
    $config = $raw | ConvertFrom-Json
    if (!$config.gateways.local) { throw 'The cloud configuration has no "local" gateway (config/cloud-web.local.json, gateways.local).' }
    $localOrigin = [string]$config.gateways.local
    $hostname = ([uri]$localOrigin).DnsSafeHost
    $data = if ($env:HOMEHUB_DATA) { $env:HOMEHUB_DATA } else { Join-Path $env:LOCALAPPDATA 'HomeHub' }
    if (!(Test-Path -LiteralPath $data -PathType Container)) { throw 'Install HomeHub first. Run as the Windows user that owns its data.' }
    $hosts = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'
    $hostsBytes = [IO.File]::ReadAllBytes($hosts)
    if ($hostsBytes -contains 0) { throw 'Unexpected hosts encoding; no changes made. Configure the hosts file manually.' }
    $mapped = @()
    foreach ($line in ([Text.Encoding]::UTF8.GetString($hostsBytes).TrimStart([char]0xFEFF) -split "`n")) {
        $fields = @((($line -split '#',2)[0].Trim() -split '\s+') | Where-Object { $_ })
        if ($fields.Count -gt 1 -and $fields[1..($fields.Count-1)] -contains $hostname) { $mapped += $fields[0] }
    }
    if (@($mapped | Where-Object { $_ -ne '127.0.0.1' }).Count) { throw "Conflicting hosts entry for $hostname. Resolve it manually first; nothing changed." }
    $tlsArgs = @('--acme', '--this-pc')
    if ($UseExistingPem) {
        $cert = Join-Path $data 'lan-cert.pem'
        $key = Join-Path $data 'lan-key.pem'
        $tlsArgs = @('--this-pc')
    } else {
        $certDir = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) ('HomeHub-ACME\certificates\' + $hostname)
        $cert = Join-Path $certDir ($hostname + '-chain.pem')
        $key = Join-Path $certDir ($hostname + '-key.pem')
    }
    if (!(Test-Path -LiteralPath $cert -PathType Leaf) -or !(Test-Path -LiteralPath $key -PathType Leaf)) {
        throw 'Certificate/key missing. Run scripts\Prepare-CloudCertificate.bat and finish the Let''s Encrypt wizard first (or explicitly use -UseExistingPem for existing legacy files).'
    }
    Write-Host "Site: $($config.cloudOrigin)"
    Write-Host "Local gateway: $localOrigin -> 127.0.0.1 (this computer only)"
    Write-Host "Data: $data"
    Write-Host "Certificate: $cert"
    Write-Host 'This sets the "local" listener in gateways.json to this-PC-only mode (a backup of the file is kept). Any "remote" (Tailscale) listener is kept unchanged. It does not open the firewall or install a root CA.'
    if ((Read-Host 'Type SETUP to approve these local changes') -cne 'SETUP') { throw 'Setup cancelled.' }
    # Validate the certificate and write the gateway configuration before touching hosts.
    & $node $configure @tlsArgs
    if ($LASTEXITCODE) { throw 'Gateway configuration failed. Hosts file not changed.' }
    if (!$mapped.Count) {
        $backup = Join-Path $data ('hosts-before-cloud-' + [guid]::NewGuid().ToString('N') + '.bak')
        # Refuse concurrent hosts edits instead of overwriting them.
        if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($hosts)) -cne [Convert]::ToBase64String($hostsBytes)) { throw 'Hosts changed during setup. Gateway config saved; rerun setup to finish DNS.' }
        [IO.File]::Copy($hosts, $backup, $false)
        [IO.File]::AppendAllText($hosts, "`r`n127.0.0.1`t$hostname`t# HomeHub local gateway`r`n", [Text.Encoding]::ASCII)
        Write-Host "Hosts backup: $backup"
    }
    & ipconfig.exe /flushdns
    if ($LASTEXITCODE) { throw 'DNS flush failed; configuration saved. Retry ipconfig /flushdns.' }
    $resolved = @([Net.Dns]::GetHostAddresses($hostname) | ForEach-Object { $_.IPAddressToString })
    if ($resolved.Count -ne 1 -or $resolved[0] -ne '127.0.0.1') { throw 'Gateway hostname did not resolve exclusively to 127.0.0.1. Check DNS before connecting.' }
    Write-Host 'Local listener saved. Run scripts\Test-CloudGateways.bat as the normal HomeHub user to verify the live certificate and DNS.'
    Write-Host 'Update/start HomeHub, run Manage.cmd lan-status, then open the cloud site.'
    exit 0
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
