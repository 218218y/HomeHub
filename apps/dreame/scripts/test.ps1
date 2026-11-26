$ErrorActionPreference = 'Stop'
Push-Location (Split-Path $PSScriptRoot)
try {
    npm.cmd run build
    if ($LASTEXITCODE) { throw 'Web build failed' }
    npm.cmd test
    if ($LASTEXITCODE) { throw 'Browser tests failed' }
    cargo test --locked
    if ($LASTEXITCODE) { throw 'Rust tests failed' }
} finally { Pop-Location }
