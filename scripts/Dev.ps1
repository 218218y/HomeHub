# Restores the same locked dependencies used by the source build.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$devArgs = @($args)
$node = (Get-Command node.exe -ErrorAction Stop).Source
$version = & $node -p 'process.versions.node'
if ($LASTEXITCODE -or ([version]$version -lt [version]'22.12.0') -or (([version]$version).Major -eq 23)) {
    throw 'HomeHub DEV requires Node.js 22.12+ or Node.js 24+ (use the project-pinned Node version when possible).'
}
$main = Join-Path $PSScriptRoot 'dev/main.mjs'
if ($devArgs.Count -eq 1 -and $devArgs[0] -eq 'check') {
    & $node --test (Join-Path $PSScriptRoot 'dev/fixtures.test.mjs')
    exit $LASTEXITCODE
}
if ($devArgs.Count -gt 0 -and $devArgs[0] -in @('status','stop')) {
    & $node $main @devArgs
    exit $LASTEXITCODE
}
$verify = $devArgs.Count -eq 1 -and $devArgs[0] -eq 'verify'
$browser = $devArgs.Count -eq 1 -and $devArgs[0] -eq 'verify-browser'
$planArgs = @(if ($verify -or $browser) { 'all' } else { $devArgs })
$plan = & $node $main plan @planArgs
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$plan = $plan | ConvertFrom-Json

function Restore-DevDependencies([string]$Directory) {
    $hash = & $node "$PSScriptRoot/dev/dependencies.mjs" $Directory
    if ($LASTEXITCODE) { throw "Cannot check DEV dependencies: $Directory" }
    if ($hash) { return }
    Write-Host "Restoring locked DEV dependencies: $Directory"
    & npm.cmd --prefix $Directory ci --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE) { throw "npm ci failed: $Directory" }
    & $node "$PSScriptRoot/dev/dependencies.mjs" $Directory --stamp
    if ($LASTEXITCODE) { throw "Cannot verify installed DEV dependencies: $Directory" }
}

. "$PSScriptRoot/WorkspaceWebAccess.ps1"
$homeHubWebAccess = Open-HomeHubWebAccess $root
try {
    foreach ($directory in $plan.packages) { Restore-DevDependencies $directory }
    if ($verify) {
        & $node --test --test-concurrency=1 (Join-Path $PSScriptRoot 'dev/server.test.mjs') (Join-Path $PSScriptRoot 'dev/manager.test.mjs')
    } elseif ($browser) {
        & $node --test (Join-Path $PSScriptRoot 'dev/browser.test.mjs')
    } else {
        & $node $main @devArgs
    }
    exit $LASTEXITCODE
} finally {
    if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() }
}
