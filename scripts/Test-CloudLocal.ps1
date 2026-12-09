# Run without elevation as the Windows user who uses HomeHub.
$ErrorActionPreference = 'Stop'
try {
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
    $raw = & $node (Join-Path $PSScriptRoot 'configure-cloud-lan.mjs') --describe
    if ($LASTEXITCODE) { throw 'Cloud configuration validation failed.' }
    $config = $raw | ConvertFrom-Json
    $gateway = [uri]$config.gatewayOrigin
    $resolved = @([Net.Dns]::GetHostAddresses($gateway.DnsSafeHost) | ForEach-Object { $_.IPAddressToString })
    if ($resolved.Count -ne 1 -or $resolved[0] -ne '127.0.0.1') { throw ('Gateway DNS does not resolve exclusively to this PC: ' + ($resolved -join ', ')) }
    Write-Host 'DNS: OK (127.0.0.1)'
    $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
    if (!(Test-Path -LiteralPath $curl)) { throw 'Windows curl.exe is missing; open the gateway directly in Edge to verify HTTPS.' }
    # Do not use -k or follow redirects. Schannel checks the Windows trust store.
    $code = & $curl --silent --show-error --noproxy '*' --connect-timeout 5 --max-time 15 --output NUL --write-out '%{http_code}' ($config.gatewayOrigin + '/')
    if ($LASTEXITCODE -ne 0) { throw 'Local HTTPS failed. Check Manage.cmd lan-status, certificate validity, and that HomeHub is running. Do not bypass certificate errors.' }
    if ($code -ne '200') { throw "Unexpected HTTP response from gateway: $code" }
    Write-Host 'Local HTTPS and gateway response: OK'
    $code = & $curl --silent --show-error --connect-timeout 10 --max-time 20 --output NUL --write-out '%{http_code}' ($config.cloudOrigin + '/')
    if ($LASTEXITCODE -ne 0 -or $code -ne '200') { throw 'Public site failed HTTPS or HTTP status check.' }
    Write-Host 'Public website: OK'
    Write-Host 'Open the public website in Edge and allow local network access if prompted. Browser embedding and physical devices still require a manual test.'
    exit 0
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
