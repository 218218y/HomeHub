# A common receipt for DEV, local build and test. Call under the existing
# workspace web lock. npm ci is always the fallback, never npm install.
# One lockfile at the root covers every application, so there is one installation.
function Restore-HomeHubNpm {
    $directory = Split-Path -Parent $PSScriptRoot
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $checker = Join-Path $PSScriptRoot 'dev/dependencies.mjs'
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $receipt = & $node $checker $directory
    if ($LASTEXITCODE) { throw "Could not verify npm dependencies: $directory" }
    if ($env:HOMEHUB_FRESH_BUILD -ne '1') {
        if ($receipt) {
            Write-Host "[npm] Reusing verified dependencies: $directory ($([math]::Round($timer.Elapsed.TotalSeconds, 1))s)"
            return
        }
    }
    Write-Host "[npm] Restoring locked dependencies: $directory"
    & npm.cmd --prefix $directory ci --ignore-scripts --include=dev --include=optional --prefer-offline --no-audit --no-fund
    if ($LASTEXITCODE) { throw "npm ci failed: $directory" }
    & $node $checker $directory --stamp
    if ($LASTEXITCODE) { throw "Could not verify restored npm dependencies: $directory" }
    Write-Host "[npm] Dependencies restored in $([math]::Round($timer.Elapsed.TotalSeconds, 1))s."
}
