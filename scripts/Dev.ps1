# Source preview only. Never invokes Install, Update, Build or the installed supervisor.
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
$verify = $devArgs.Count -eq 1 -and $devArgs[0] -eq 'verify'
if ($verify) { $devArgs = @('all') }
if ($devArgs.Count -gt 0 -and $devArgs[0] -in @('status','stop')) {
    & $node $main @devArgs
    exit $LASTEXITCODE
}
$ids = @($devArgs | Where-Object { $_ -ne '--no-browser' } | ForEach-Object { $_ -split ',' })
$valid = @('all','hub','camera','dreame','climate','lighting','switcher','aircare')
foreach ($id in $ids) { if ($id -notin $valid) { throw "Unknown DEV component: $id. Use: $($valid -join ', ')" } }
if (!$ids.Count -or 'all' -in $ids) { $ids = $valid | Where-Object { $_ -ne 'all' } }
$npm = (Get-Command npm.cmd -ErrorAction Stop).Source
function Restore-DevDependencies([string]$directory, [string]$mutexName) {
    $lock = [Threading.Mutex]::new($false, $mutexName)
    $held = $false
    try {
        try { $held = $lock.WaitOne() } catch [Threading.AbandonedMutexException] { $held = $true }
        $stamp = Join-Path $directory 'node_modules/.homehub-dev-dependencies'
        $hash = (Get-FileHash -LiteralPath (Join-Path $directory 'package-lock.json') -Algorithm SHA256).Hash + ':' + `
            (Get-FileHash -LiteralPath (Join-Path $directory 'package.json') -Algorithm SHA256).Hash + ':' + $version + ':' + (& $node -p 'process.arch')
        $installed = Test-Path -LiteralPath (Join-Path $directory 'node_modules/vite/package.json') -PathType Leaf
        $installed = $installed -and (Test-Path -LiteralPath (Join-Path $directory 'node_modules/react/package.json') -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $directory 'node_modules/react-dom/package.json') -PathType Leaf)
        if ($directory -ne $root) { $installed = $installed -and (Test-Path -LiteralPath (Join-Path $directory 'node_modules/lucide-react/package.json') -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $directory 'node_modules/@fontsource-variable/heebo/package.json') -PathType Leaf) }
        if ($installed -and (Test-Path -LiteralPath $stamp -PathType Leaf) -and ((Get-Content -LiteralPath $stamp -Raw).Trim() -eq $hash)) { return }
        Write-Host "Restoring locked DEV dependencies: $directory"
        & $npm --prefix $directory ci --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE) { throw "npm ci failed: $directory" }
        Set-Content -LiteralPath $stamp -Value $hash -Encoding ASCII
    } finally { if ($held) { $lock.ReleaseMutex() }; $lock.Dispose() }
}
Restore-DevDependencies $root 'Local\HomeHub-WebDependencies'
foreach ($id in @('dreame','climate')) { if ($id -in $ids) { Restore-DevDependencies (Join-Path $root "apps/$id") "Local\HomeHub-Dev-$id-Dependencies" } }
if ($verify) {
    & $node --test (Join-Path $PSScriptRoot 'dev/server.test.mjs')
    exit $LASTEXITCODE
}
& $node $main @devArgs
exit $LASTEXITCODE
