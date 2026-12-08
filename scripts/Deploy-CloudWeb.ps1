$ErrorActionPreference = 'Stop'
try {
    if ($args.Count) { throw 'Deploy-CloudWeb uses the existing Wrangler login; no token arguments are required.' }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
    $null = Get-Command npm.cmd -CommandType Application -ErrorAction Stop
    & $node (Join-Path $PSScriptRoot 'deploy-cloud-web.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'Deployment did not complete. Check the error above.' }
    Write-Host 'Deployment accepted. Check the custom domain in your browser.'
    exit 0
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
