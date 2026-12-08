# Run as Administrator under the same Windows user that runs HomeHub.
$ErrorActionPreference = 'Stop'
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Right-click Setup-CloudLocal.bat and Run as administrator using the SAME Windows account as HomeHub.'
    }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
    $configure = Join-Path $PSScriptRoot 'configure-cloud-lan.mjs'
    $raw = & $node $configure --describe
    if ($LASTEXITCODE) { throw 'Cloud configuration validation failed.' }
    $config = $raw | ConvertFrom-Json
    $hostname = ([uri]$config.gatewayOrigin).DnsSafeHost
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
    $cert = Join-Path $data 'lan-cert.pem'
    $key = Join-Path $data 'lan-key.pem'
    $hasCert = Test-Path -LiteralPath $cert -PathType Leaf
    $hasKey = Test-Path -LiteralPath $key -PathType Leaf
    if ($hasCert -ne $hasKey) { throw 'Only one LAN TLS file exists. Resolve the existing certificate/key pair first.' }
    if (!$hasCert) {
        $mkcert = Get-Command mkcert.exe -CommandType Application -ErrorAction SilentlyContinue
        if (!$mkcert) { throw 'Install mkcert from https://github.com/FiloSottile/mkcert/releases, put it on PATH and rerun, or prepare your own trusted LAN certificate.' }
    }
    Write-Host "Site: $($config.cloudOrigin)"
    Write-Host "Gateway: $($config.gatewayOrigin) -> 127.0.0.1 (this computer only)"
    Write-Host "Data: $data"
    Write-Host 'This replaces the enabled LAN gateway configuration with this-PC-only mode (backup retained). It does not open the firewall.'
    if (!$hasCert) { Write-Host 'mkcert will install a locally trusted CA and issue a certificate. Only do this on a computer you administer.' }
    if ((Read-Host 'Type SETUP to approve these local changes') -cne 'SETUP') { throw 'Setup cancelled.' }
    if (!$hasCert) {
        & $mkcert.Source -install
        if ($LASTEXITCODE) { throw 'mkcert CA installation failed.' }
        $stage = Join-Path $data ('cloud-tls-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $stage | Out-Null
        try {
            & $mkcert.Source -cert-file (Join-Path $stage 'cert.pem') -key-file (Join-Path $stage 'key.pem') $hostname
            if ($LASTEXITCODE) { throw 'mkcert certificate generation failed.' }
            [IO.File]::Copy((Join-Path $stage 'cert.pem'), $cert, $false)
            try { [IO.File]::Copy((Join-Path $stage 'key.pem'), $key, $false) }
            catch { Remove-Item -LiteralPath $cert -Force; throw }
        } finally { Remove-Item -LiteralPath $stage -Recurse -Force }
    }
    # Validate the certificate and write the gateway configuration before touching hosts.
    & $node $configure --this-pc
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
    Write-Host 'Local configuration saved. Existing certificate trust and actual browser access still need verification.'
    Write-Host 'Update/start HomeHub, run Manage.cmd lan-status, then open the cloud site.'
    exit 0
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
