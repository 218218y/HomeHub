# Run without elevation as the Windows user who uses HomeHub. Read-only: checks DNS, certificates,
# listener answers and the public site's policy for every gateway path of the cloud configuration.
$ErrorActionPreference = 'Stop'
$failed = $false
function Pass($message) { Write-Host "[OK]   $message" }
function Fail($message) { Write-Host "[FAIL] $message" -ForegroundColor Red; $script:failed = $true }
function Note($message) { Write-Host "[INFO] $message" }
try {
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
    $raw = & $node (Join-Path $PSScriptRoot 'configure-cloud-lan.mts') --describe
    if ($LASTEXITCODE) { throw 'Cloud configuration validation failed.' }
    $config = $raw | ConvertFrom-Json
    $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
    if (!(Test-Path -LiteralPath $curl)) { throw 'Windows curl.exe is missing; open the gateways directly in Edge to verify HTTPS.' }
    function Resolve-Name($hostname) {
        try { @([Net.Dns]::GetHostAddresses($hostname) | Where-Object { $_.AddressFamily -eq 'InterNetwork' } | ForEach-Object { $_.IPAddressToString }) } catch { @() }
    }
    # Never -k and never follow redirects: Schannel checks the Windows trust store and the name.
    function Get-Status($url, [string[]]$extra = @()) {
        $code = & $curl --silent --show-error --noproxy '*' --connect-timeout 5 --max-time 15 --output NUL --write-out '%{http_code}' @extra $url
        if ($LASTEXITCODE -ne 0) { return $null }
        return $code
    }

    $local = [string]$config.gateways.local
    if ($local) {
        $hostname = ([uri]$local).DnsSafeHost
        $resolved = @(Resolve-Name $hostname)
        if ($resolved.Count -eq 1 -and $resolved[0] -eq '127.0.0.1') { Pass "Local DNS: $hostname -> 127.0.0.1" }
        else { Fail ("Local DNS: $hostname resolves to " + ($(if ($resolved.Count) { $resolved -join ', ' } else { 'nothing' })) + '; expected only 127.0.0.1 (run scripts\Setup-CloudLocal.bat).') }
        $code = Get-Status ($local + '/')
        if ($code -eq '200') { Pass 'Local HTTPS and gateway response' }
        elseif ($null -eq $code) { Fail 'Local HTTPS failed. Check Manage.cmd lan-status, certificate validity, and that HomeHub is running. Do not bypass certificate errors.' }
        else { Fail "Unexpected HTTP response from the local gateway: $code" }
        $body = & $curl --silent --noproxy '*' --connect-timeout 5 --max-time 15 --include -H ('Origin: ' + $config.cloudOrigin) ($local + '/homehub-probe')
        $text = ($body | Out-String)
        if ($LASTEXITCODE -eq 0 -and $text -match '(?m)^HTTP/\S+ 200' -and $text -match ('(?mi)^Access-Control-Allow-Origin: ' + [regex]::Escape($config.cloudOrigin) + '\s*$') -and $text -match '"path":"local"') {
            Pass 'Local probe answers the site (path: local)'
        } else { Fail 'The local gateway does not answer /homehub-probe for the site. Update HomeHub on this computer before deploying the new site.' }
    } else { Note 'The cloud configuration has no local gateway.' }

    $remote = [string]$config.gateways.remote
    if ($remote) {
        $hostname = ([uri]$remote).DnsSafeHost
        $listener = $config.listeners.remote
        $resolved = @(Resolve-Name $hostname)
        if ($listener -and $listener.hostname -ne $hostname) { Note "The remote listener of this computer answers as $($listener.hostname), not $hostname (run scripts\Setup-Tailnet.bat migrate or prepare)." }
        if ($listener -and $listener.hostname -eq $hostname) {
            if ($resolved.Count -eq 1 -and $resolved[0] -eq $listener.address) { Pass "Remote DNS: $hostname -> $($listener.address) (this computer's Tailscale address)" }
            else { Fail ("Remote DNS: $hostname resolves to " + ($(if ($resolved.Count) { $resolved -join ', ' } else { 'nothing' })) + "; the remote listener uses $($listener.address). Update the A record (DNS only).") }
        } elseif ($resolved.Count -eq 1 -and $resolved[0] -match '^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.') { Pass "Remote DNS: $hostname -> $($resolved[0]) (a Tailscale address)" }
        else { Fail ("Remote DNS: $hostname resolves to " + ($(if ($resolved.Count) { $resolved -join ', ' } else { 'nothing' })) + '; expected one Tailscale address. Is the A record in place and Tailscale connected?') }
        $code = Get-Status ($remote + '/')
        # The gateway admits only the allowed Tailscale devices; this computer is usually not one of them.
        if ($code -eq '200') { Pass 'Remote HTTPS: valid certificate, and this computer is an allowed device' }
        elseif ($code -eq '403') { Pass 'Remote HTTPS: valid certificate; the listener refuses this computer as it is not an allowed device (expected on the home computer)' }
        elseif ($null -eq $code) { Fail 'Remote HTTPS failed (no connection or an invalid certificate). Check Tailscale, the firewall rule, scripts\Setup-Tailnet.bat check and Manage.cmd lan-status.' }
        else { Fail "Unexpected HTTP response from the remote gateway: $code" }
    } else { Note 'The cloud configuration has no remote gateway.' }

    $headers = & $curl --silent --show-error --connect-timeout 10 --max-time 20 --output NUL --dump-header - ($config.cloudOrigin + '/')
    $text = ($headers | Out-String)
    if ($LASTEXITCODE -ne 0 -or $text -notmatch '(?m)^HTTP/\S+ 200') { Fail 'Public site failed the HTTPS or HTTP status check.' }
    else {
        Pass 'Public website answers'
        $csp = [regex]::Match($text, '(?mi)^Content-Security-Policy:\s*(.+)$').Groups[1].Value
        foreach ($directive in @('connect-src', 'frame-src')) {
            $value = [regex]::Match($csp, '(?:^|;)\s*' + $directive + '\s+([^;]*)').Groups[1].Value -split '\s+'
            $missing = @(@($local, $remote) | Where-Object { $_ -and $value -notcontains $_ })
            if ($missing.Count) { Fail ("The deployed site's $directive does not allow " + ($missing -join ', ') + '; build and deploy the site (scripts\Deploy-CloudWeb.bat) after HomeHub is updated.') }
            else { Pass "Public site $directive allows every configured gateway" }
        }
    }
    if ($failed) { exit 1 }
    Write-Host 'Open the public website in Edge and allow local network access if prompted. Browser embedding and physical devices still require a manual test.'
    exit 0
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
