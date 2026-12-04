# Restores the same locked dependencies used by the source build.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$devArgs = @($args)
$node = (Get-Command node.exe -ErrorAction Stop).Source
$version = & $node -p 'process.versions.node'
if ($LASTEXITCODE -or ([version]$version -lt [version]'22.12.0') -or (([version]$version).Major -eq 23)) {
    throw 'HomeHub DEV requires Node.js 22.12+ or Node.js 24+ (use the project-pinned Node version when possible).'
}
$nodeFlags = @(if ([version]$version -lt [version]'22.18.0') { '--experimental-strip-types' })
$main = Join-Path $PSScriptRoot 'dev/main.mjs'
if ($devArgs.Count -eq 1 -and $devArgs[0] -eq 'check') {
    & $node @nodeFlags --test (Join-Path $PSScriptRoot 'dev/fixtures.test.mjs')
    exit $LASTEXITCODE
}
if ($devArgs.Count -gt 0 -and $devArgs[0] -in @('status','stop','doctor','recover','snapshot')) {
    & $node @nodeFlags $main @devArgs
    exit $LASTEXITCODE
}
$verify = $devArgs.Count -eq 1 -and $devArgs[0] -eq 'verify'
$browser = $devArgs.Count -eq 1 -and $devArgs[0] -eq 'verify-browser'
$sandbox = $devArgs.Count -eq 1 -and $devArgs[0] -eq 'verify-sandbox'
$profileCommand = $devArgs.Count -gt 0 -and $devArgs[0] -eq 'profile'
$plan = if (!$profileCommand) {
    $planArgs = @(if ($verify -or $browser -or $sandbox) { 'all' } else { $devArgs })
    $output = & $node @nodeFlags $main plan @planArgs
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
    $output | ConvertFrom-Json
}

function Restore-DevDependencies([string]$Directory) {
    $hash = & $node @nodeFlags "$PSScriptRoot/dev/dependencies.mjs" $Directory
    if ($LASTEXITCODE) { throw "Cannot check DEV dependencies: $Directory" }
    if ($hash) { return }
    Write-Host "Restoring locked DEV dependencies: $Directory"
    & npm.cmd --prefix $Directory ci --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE) { throw "npm ci failed: $Directory" }
    & $node @nodeFlags "$PSScriptRoot/dev/dependencies.mjs" $Directory --stamp
    if ($LASTEXITCODE) { throw "Cannot verify installed DEV dependencies: $Directory" }
}

function Restore-LightingSandbox {
    $python = (Get-Command python.exe -CommandType Application -TotalCount 1 -ErrorAction Stop).Source
    $pythonVersion = & $python -I -c 'import platform; print(platform.python_version())'
    if ($LASTEXITCODE) { throw 'Cannot read the Python version.' }
    $profile = & $node @nodeFlags $main python-home $pythonVersion $python
    if ($LASTEXITCODE) { throw 'Cannot locate the Lighting Sandbox environment.' }
    $folder = ($profile | ConvertFrom-Json).directory
    $environment = Join-Path $folder 'venv'
    $interpreter = Join-Path $environment 'Scripts/python.exe'
    $stamp = Join-Path $folder 'ready'
    if (!(Test-Path -LiteralPath $stamp -PathType Leaf) -or !(Test-Path -LiteralPath $interpreter -PathType Leaf)) {
        & $python -I -m venv $environment
        if ($LASTEXITCODE) { throw 'Cannot create the Lighting Sandbox environment.' }
        $sharedMetadata = Join-Path $root 'shared/python/local_home/pyproject.toml'
        $sharedRequirements = @(& $python -I -c "import sys,tomllib; print(*tomllib.load(open(sys.argv[1], 'rb'))['project']['dependencies'], sep=chr(10))" $sharedMetadata)
        if ($LASTEXITCODE) { throw 'Cannot read the shared Python dependencies.' }
        & $interpreter -I -m pip --isolated install --disable-pip-version-check -r (Join-Path $root 'apps/lighting/requirements.txt') @sharedRequirements
        if ($LASTEXITCODE) { throw 'Cannot install the Lighting Sandbox dependencies.' }
        & $interpreter -I -m pip --isolated check
        if ($LASTEXITCODE) { throw 'The Lighting Sandbox dependencies are inconsistent.' }
        [IO.File]::WriteAllText($stamp, $pythonVersion)
    }
    $env:HOMEHUB_DEV_PYTHON = $interpreter
}
. "$PSScriptRoot/WorkspaceWebAccess.ps1"
$homeHubWebAccess = Open-HomeHubWebAccess $root
try {
    foreach ($directory in $plan.packages) { Restore-DevDependencies $directory }
    if ($sandbox -or $profileCommand -or $plan.mode -eq 'sandbox') { Restore-LightingSandbox }
    if ($verify) {
        & $node @nodeFlags --test --test-concurrency=1 (Join-Path $PSScriptRoot 'dev/server.test.mjs') (Join-Path $PSScriptRoot 'dev/manager.test.mjs')
    } elseif ($browser) {
        & $node @nodeFlags --test (Join-Path $PSScriptRoot 'dev/browser.test.mjs')
    } elseif ($sandbox) {
        & $node @nodeFlags --test --test-concurrency=1 (Join-Path $PSScriptRoot 'dev/sandbox.test.mjs') (Join-Path $PSScriptRoot 'dev/profile.test.mjs')
    } else {
        & $node @nodeFlags $main @devArgs
    }
    exit $LASTEXITCODE
} finally {
    if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() }
}
