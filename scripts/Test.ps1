[CmdletBinding()]
param(
    [string]$Component = 'all',
    [string]$Distribution,
    [string]$ReportPath,
    [string]$NodeBinary = (Get-Command node.exe).Source
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/WorkspaceWebAccess.ps1"
$homeHubWebAccess = Open-HomeHubWebAccess (Split-Path -Parent $PSScriptRoot)
try {
. "$PSScriptRoot/Common.ps1"
. "$PSScriptRoot/WorkspaceStorage.ps1"
. "$PSScriptRoot/Test-Evidence.ps1"
$root = Split-Path -Parent $PSScriptRoot
$registry = ReadHomeHubRegistry
$known = @('platform') + @($registry.apps.PSObject.Properties.Name)
if ($Component -notin (@('all','lifecycle') + $known)) { throw "Unknown test component $Component." }
$targets = if ($Component -eq 'all') { $known } else { @($Component.ToLowerInvariant()) }
if ($ReportPath -and $Component -notin 'platform','camera','lifecycle') { throw 'Select one supported Node test suite for a report.' }
$nodeReport = @(if ($ReportPath) { Get-HomeHubTestReporter $ReportPath })
foreach ($id in $targets) {
    $source = Join-Path $root "apps/$id"
    switch ($id) {
        { $_ -in 'platform','hub' } {
            $directories = if ($id -eq 'platform') { "$root/platform" } else { "$root/hub","$root/hub/frontend" }
            foreach ($file in Get-ChildItem -LiteralPath $directories -File | Where-Object Extension -in '.mjs','.js') {
                & $NodeBinary --check $file.FullName
                if ($LASTEXITCODE) { throw "Syntax check failed for $($file.Name)." }
            }
            if ($id -eq 'hub') {
                if (!(Test-Path -LiteralPath "$root/node_modules/vite/package.json")) {
                    & npm.cmd --prefix $root ci --ignore-scripts --no-audit --no-fund
                    if ($LASTEXITCODE) { throw 'Could not restore the pinned Hub frontend tools.' }
                }
                & $NodeBinary "$root/node_modules/typescript/bin/tsc" --project "$root/hub/tsconfig.json"
                if ($LASTEXITCODE) { throw 'Hub strict type check failed.' }
                & $NodeBinary "$root/hub/build.mjs" --check
                if ($LASTEXITCODE) { throw 'Hub frontend build check failed.' }
                & $NodeBinary --test "$root/tests/hub-contracts.test.mjs" "$root/tests/presentation-theme.test.mjs" "$root/tests/presentation-assets.test.mjs"
                if ($LASTEXITCODE) { throw 'Hub system contracts failed.' }
            }
            if ($id -eq 'platform') {
                $tools = Get-Content -LiteralPath "$root/package.json" -Raw | ConvertFrom-Json
                $compiler = Join-Path $root 'node_modules/typescript/bin/tsc'
                $installedCompiler = Join-Path $root 'node_modules/typescript/package.json'
                $installedTypes = Join-Path $root 'node_modules/@types/node/package.json'
                $currentCompiler = if (Test-Path -LiteralPath $installedCompiler) { (Get-Content -LiteralPath $installedCompiler -Raw | ConvertFrom-Json).version }
                $currentTypes = if (Test-Path -LiteralPath $installedTypes) { (Get-Content -LiteralPath $installedTypes -Raw | ConvertFrom-Json).version }
                if (!(Test-Path -LiteralPath $compiler -PathType Leaf) -or $currentCompiler -ne $tools.devDependencies.typescript -or
                    $currentTypes -ne $tools.devDependencies.'@types/node') {
                    & npm.cmd --prefix $root ci --ignore-scripts --no-audit --no-fund
                    if ($LASTEXITCODE) { throw 'Could not restore the pinned Platform type checker.' }
                }
                & $NodeBinary $compiler --project "$root/tsconfig.platform.json"
                if ($LASTEXITCODE) { throw 'Platform strict type check failed.' }
                $testFiles = @("$root/tests/gateway.test.mjs", "$root/tests/maintenance.test.mjs",
                    "$root/tests/workspace-storage.test.mjs", "$root/tests/updater-source.test.mjs", "$root/tests/distribution-trust.test.mjs",
                    "$root/tests/coordinators.test.mjs", "$root/tests/lighting-preparation.test.mjs", "$root/tests/release-store.test.mjs", "$root/tests/build-evidence.test.mjs",
                    "$root/tests/registry.test.mjs", "$root/tests/cluster/agent.test.mjs", "$root/tests/cluster/catalog.test.mjs",
                    "$root/tests/cluster/definitions.test.mjs", "$root/tests/cluster/shadow-agent.test.mjs", "$root/tests/cluster/owner.test.mjs",
                    "$root/tests/cluster/lighting-dispatch.test.mjs", "$root/tests/cluster/lighting-pilot.test.mjs")
                Invoke-HomeHubNodeTests $NodeBinary ($nodeReport + $testFiles)
                if ($LASTEXITCODE) { throw 'Platform behavior tests failed.' }
            }
        }
        'camera' {
            & "$PSScriptRoot/Build-DeviceWeb.ps1" -Component camera -OutputDirectory "$source/.web"
            Invoke-HomeHubNodeTests $NodeBinary ($nodeReport + "$source/tests/*.test.mjs")
            if ($LASTEXITCODE) { throw 'Camera JavaScript tests failed.' }
            $scratch = Join-Path "$root/.test-state" ('go-' + [guid]::NewGuid().ToString('N'))
            try { & "$source/Build-DeviceTool.ps1" -RuntimeDirectory $scratch -TestOnly }
            finally {
                $item = Get-Item -LiteralPath $scratch -ErrorAction SilentlyContinue
                if ($item -and $item.Parent.FullName -eq [IO.Path]::GetFullPath("$root/.test-state") -and
                    $item.Name -cmatch '^go-[a-f0-9]{32}$' -and !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    Remove-Item -LiteralPath $item.FullName -Recurse -Force
                }
            }
        }
        'dreame' {
            $scratch = Join-Path "$root/.test-state" ('dreame-' + [guid]::NewGuid().ToString('N'))
            try { & "$source/scripts/build.ps1" -TestOnly -BuildWorkDirectory $scratch }
            finally {
                $item = Get-Item -LiteralPath $scratch -Force -ErrorAction SilentlyContinue
                if ($item) { Remove-WorkspaceEntry $item -Apply | Out-Null }
            }
        }
        { $registry.apps.$id.adapter -eq 'python' } {
            if ($registry.apps.$id.build.script -cnotmatch '^(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.ps1$') { throw "Invalid test script for $id." }
            $builder = Join-Path $source $registry.apps.$id.build.script
            & $builder -TestOnly
        }
        'lifecycle' {
            $restore = @{}
            $lock = $null
            try {
                foreach ($name in 'HOMEHUB_TEST_DISTRIBUTION','PLAYWRIGHT_PATH','BROWSER_PATH') {
                    $restore[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
                }
                if ($Distribution) { $env:HOMEHUB_TEST_DISTRIBUTION = [IO.Path]::GetFullPath($Distribution) }
                if (!$env:PLAYWRIGHT_PATH) { $env:PLAYWRIGHT_PATH = Join-Path $root 'apps/dreame/node_modules/playwright/index.mjs' }
                if (!(Test-Path -LiteralPath $env:PLAYWRIGHT_PATH -PathType Leaf)) { throw 'Build Dreame or set PLAYWRIGHT_PATH.' }
                if (!$env:BROWSER_PATH) {
                    $edge = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft/Edge/Application/msedge.exe'
                    if (Test-Path -LiteralPath $edge) { $env:BROWSER_PATH = $edge }
                }
                if (!$env:HOMEHUB_TEST_DISTRIBUTION -or
                    [IO.Path]::GetFullPath($env:HOMEHUB_TEST_DISTRIBUTION).TrimEnd('\') -eq $root) {
                    $lock = OpenHomeHubArtifacts
                }
                & $NodeBinary --test --test-concurrency=1 @nodeReport "$root/tests/lifecycle.test.mjs" "$root/tests/registered-component.test.mjs"
                if ($LASTEXITCODE) { throw 'Mandatory Windows lifecycle tests failed.' }
            } finally {
                if ($lock) { $lock.Dispose() }
                foreach ($name in $restore.Keys) { [Environment]::SetEnvironmentVariable($name, $restore[$name], 'Process') }
            }
        }
    }
}
} finally {
    if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() }
}
