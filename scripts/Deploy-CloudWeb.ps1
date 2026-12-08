[CmdletBinding()]
param([switch]$ForgetToken)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$tokenFile = $null
$bstr = [IntPtr]::Zero
$originalToken = $env:CLOUDFLARE_API_TOKEN
try {
    $configFile = Join-Path $root 'config/cloud-deploy.local.json'
    if (!(Test-Path -LiteralPath $configFile -PathType Leaf)) {
        throw 'Copy config/cloud-deploy.example.json to config/cloud-deploy.local.json and set the account ID and project name first.'
    }
    $config = Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($config.accountId -cnotmatch '^[a-f0-9]{32}$' -or $config.projectName -cnotmatch '^[a-z0-9]([a-z0-9-]{0,56}[a-z0-9])?$') { throw 'Invalid Cloudflare deployment configuration.' }
    $tokenDirectory = Join-Path $env:LOCALAPPDATA 'HomeHubCloudDeploy'
    $tokenFile = Join-Path $tokenDirectory ($config.accountId + '.dpapi')
    if ($ForgetToken) {
        if (Test-Path -LiteralPath $tokenFile) { Remove-Item -LiteralPath $tokenFile -Force }
        Write-Host 'Saved deployment token removed. Revoke it in Cloudflare if necessary.'
        exit 0
    }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
    $null = Get-Command npm.cmd -CommandType Application -ErrorAction Stop
    $newToken = $false
    $saveToken = $false
    if (!$env:CLOUDFLARE_API_TOKEN) {
        if (Test-Path -LiteralPath $tokenFile -PathType Leaf) {
            $secure = Get-Content -LiteralPath $tokenFile -Raw | ConvertTo-SecureString
        } else {
            $secure = Read-Host 'Cloudflare Pages Edit API token (hidden)' -AsSecureString
            $newToken = $true
            $saveToken = (Read-Host 'Remember encrypted token for this Windows user? [y/N]') -eq 'y'
        }
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { $env:CLOUDFLARE_API_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr); $bstr = [IntPtr]::Zero }
    }
    & $node (Join-Path $PSScriptRoot 'deploy-cloud-web.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'Deployment did not complete. No success was recorded. Check the error above.' }
    if ($newToken -and $saveToken) {
        try {
            New-Item -ItemType Directory -Path $tokenDirectory -Force | Out-Null
            $secure | ConvertFrom-SecureString | Set-Content -LiteralPath $tokenFile -Encoding ASCII
            Write-Host 'Token saved using Windows DPAPI (current user).'
        } catch { Write-Warning 'Deployment succeeded, but the encrypted token could not be saved.' }
    }
    Write-Host 'Deployment accepted. Check the custom domain in your browser.'
    exit 0
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    $env:CLOUDFLARE_API_TOKEN = $originalToken
    if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
    if ($secure) { $secure.Dispose() }
}
