[CmdletBinding()]
param(
    [string]$Component = 'all',
    [string]$Distribution,
    [string]$ReportPath,
    [string]$CoveragePath,
    [string]$HubOutputDirectory,
    [string]$NodeBinary = (Get-Command node.exe).Source,
    [string]$GatewayOutputDirectory,
    [switch]$BuildOnly
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/WorkspaceWebAccess.ps1"
$homeHubWebAccess = Open-HomeHubWebAccess (Split-Path -Parent $PSScriptRoot)
try {
. "$PSScriptRoot/Common.ps1"
. "$PSScriptRoot/WorkspaceStorage.ps1"
. "$PSScriptRoot/Test-Evidence.ps1"
. "$PSScriptRoot/Build-Dependencies.ps1"
$root = Split-Path -Parent $PSScriptRoot
$registry = ReadHomeHubRegistry
$known = @('platform') + @($registry.apps.PSObject.Properties.Name)
if ($Component -notin (@('all','lifecycle') + $known)) { throw "Unknown test component $Component." }
if ($HubOutputDirectory -and $Component -ne 'hub') { throw 'HubOutputDirectory requires -Component hub.' }
if ($GatewayOutputDirectory -and $Component -ne 'platform') { throw 'GatewayOutputDirectory requires -Component platform.' }
if ($BuildOnly -and ($ReportPath -or !($HubOutputDirectory -or $GatewayOutputDirectory))) {
    throw 'BuildOnly requires a Hub or Gateway bundle destination and does not generate a test report.'
}
$targets = if ($Component -eq 'all') { $known } else { @($Component.ToLowerInvariant()) }
if ($ReportPath -and $Component -notin 'platform','camera','lifecycle') { throw 'Select one supported Node test suite for a report.' }
if ($CoveragePath -and ($ReportPath -or $Component -notin 'platform','hub','camera')) { throw 'Coverage is measured for platform, hub or camera, without a report.' }
$nodeReport = @(if ($ReportPath) { Get-HomeHubTestReporter $ReportPath } elseif ($CoveragePath) { Get-HomeHubCoverageReporter $CoveragePath })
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
                Restore-HomeHubNpm
                & $NodeBinary "$root/node_modules/typescript/bin/tsc" --project "$root/hub/tsconfig.json"
                if ($LASTEXITCODE) { throw 'Hub strict type check failed.' }
                $hubDestination = if ($HubOutputDirectory) { (Resolve-Path -LiteralPath $HubOutputDirectory).Path } else { '--check' }
                & $NodeBinary "$root/hub/build.mts" $hubDestination
                if ($LASTEXITCODE) { throw 'Hub frontend build check failed.' }
                if ($BuildOnly) { return }
                & $NodeBinary --test @nodeReport "$root/tests/hub-contracts.test.mjs" "$root/tests/home-schedules.test.mjs" "$root/tests/home-shortcuts.test.mjs" "$root/tests/native-shortcuts.test.mjs" "$root/tests/presentation-theme.test.mjs" "$root/tests/presentation-assets.test.mjs"
                if ($LASTEXITCODE) { throw 'Hub system contracts failed.' }
            }
            if ($id -eq 'platform') {
                Restore-HomeHubNpm
                $compiler = Join-Path $root 'node_modules/typescript/bin/tsc'
                & $NodeBinary $compiler --project "$root/tsconfig.platform.json"
                if ($LASTEXITCODE) { throw 'Platform strict type check failed.' }
                & $NodeBinary $compiler --project "$root/cloud-web/tsconfig.json"
                if ($LASTEXITCODE) { throw 'Cloud site type check failed.' }
                & $NodeBinary $compiler --project "$root/hub/tsconfig.json"
                if ($LASTEXITCODE) { throw 'Gateway dashboard type check failed.' }
                # A packaging caller can retain the exact build that was checked,
                # just as the Hub build does. CI alone still uses a no-write check.
                $gatewayDestination = if ($GatewayOutputDirectory) { (Resolve-Path -LiteralPath $GatewayOutputDirectory).Path } else { '--check' }
                & $NodeBinary "$root/hub/build-gateway.mts" $gatewayDestination
                if ($LASTEXITCODE) { throw 'Gateway dashboard build check failed.' }
                if ($BuildOnly) { return }
                $testFiles = @("$root/tests/gateway.test.mjs", "$root/tests/gateway-sessions.test.mjs", "$root/tests/gateway-tls.test.mjs", "$root/tests/portal-session.test.mjs", "$root/tests/tailnet.test.mjs", "$root/tests/cloud-build.test.mjs", "$root/tests/cloud-site.test.mjs", "$root/tests/gateway-listeners.test.mjs", "$root/tests/gateway-routes.test.mjs", "$root/tests/gateway-web-ui.test.mjs", "$root/tests/remote-desktop.test.mjs", "$root/tests/presentation-assets.test.mjs", "$root/tests/home-shortcuts.test.mjs", "$root/tests/native-shortcuts.test.mjs", "$root/tests/home-schedules.test.mjs", "$root/tests/maintenance.test.mjs", "$root/tests/safety-state.test.mjs", "$root/tests/candidate-inputs.test.mjs", "$root/tests/device-client.test.mjs",
                    "$root/tests/workspace-storage.test.mjs", "$root/tests/updater-source.test.mjs", "$root/tests/distribution-trust.test.mjs",
                    "$root/tests/coordinators.test.mjs", "$root/tests/supervisor-rpc.test.mjs", "$root/tests/supervisor-dispatch.test.mjs", "$root/tests/supervisor-turn.test.mjs", "$root/tests/supervisor-status.test.mjs", "$root/tests/import-boundaries.test.mjs", "$root/tests/application-sync.test.mjs", "$root/tests/component-cycle.test.mjs", "$root/tests/version-cleanup.test.mjs", "$root/tests/incidents.test.mjs", "$root/tests/activity-log.test.mjs", "$root/tests/problem-log.test.mjs", "$root/tests/directory-replacement.test.mjs",
                    "$root/tests/port-reader.test.mjs", "$root/tests/lighting-preparation.test.mjs", "$root/tests/release-store.test.mjs", "$root/tests/install-cleanup.test.mjs", "$root/tests/build-evidence.test.mjs",
                    "$root/tests/open-target.test.mjs", "$root/tests/launcher.test.mjs",
                    "$root/tests/registry.test.mjs", "$root/tests/coverage-summary.test.mjs", "$root/tests/compare-schema.test.mjs", "$root/tests/cluster/agent.test.mjs", "$root/tests/cluster/catalog.test.mjs",
                    "$root/tests/cluster/definitions.test.mjs", "$root/tests/cluster/shadow-agent.test.mjs", "$root/tests/cluster/owner.test.mjs",
                    "$root/tests/cluster/settings-replica.test.mjs", "$root/tests/cluster/camera-presentation.test.mjs", "$root/tests/cluster/camera-angles.test.mjs", "$root/tests/cluster/switcher-log.test.mjs", "$root/tests/cluster/home-rules.test.mjs", "$root/tests/cluster/schedule-watch.test.mjs", "$root/tests/cluster/dreame-default-device.test.mjs",
                    "$root/tests/cluster/dreame-alias.test.mjs", "$root/tests/cluster/aircare-schedules.test.mjs",
                    "$root/tests/cluster/dreame-cleaning-defaults.test.mjs",
                    "$root/tests/cluster/household-schedules.test.mjs",
                    "$root/tests/cluster/dreame-replica.test.mjs", "$root/tests/cluster/dreame-lan.test.mjs",
                    "$root/tests/cluster/dreame-run-decision.test.mjs", "$root/tests/cluster/dreame-history-run.test.mjs",
                    "$root/tests/cluster/realtime-bell.test.mjs", "$root/tests/cluster/sync-gate.test.mjs")
                Invoke-HomeHubNodeTests $NodeBinary ($nodeReport + $testFiles)
                if ($LASTEXITCODE) { throw 'Platform behavior tests failed.' }
            }
        }
        'camera' {
            & "$PSScriptRoot/Build-DeviceWeb.ps1" -Component camera -OutputDirectory "$source/.web"
            $scratch = Join-Path "$root/.test-state" ('go-' + [guid]::NewGuid().ToString('N'))
            try {
                $null = New-Item -ItemType Directory -Path $scratch -Force
                Invoke-HomeHubCameraNodeTests $NodeBinary ($nodeReport + "$source/tests/*.test.mjs") $scratch
                $toolCoverage = @{}
                if ($CoveragePath) { $toolCoverage.CoveragePath = Join-Path (Split-Path -Parent $CoveragePath) 'camera-tool.cover' }
                & "$source/Build-DeviceTool.ps1" -RuntimeDirectory $scratch -TestOnly @toolCoverage
            }
            finally {
                $item = Get-Item -LiteralPath $scratch -ErrorAction SilentlyContinue
                if ($item -and $item.Parent.FullName -eq [IO.Path]::GetFullPath("$root/.test-state") -and
                    $item.Name -cmatch '^go-[a-f0-9]{32}$' -and !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    Remove-Item -LiteralPath $item.FullName -Recurse -Force
                }
            }
        }
        'dreame' {
            & "$source/scripts/build.ps1" -TestOnly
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
                if (!$env:PLAYWRIGHT_PATH) { $env:PLAYWRIGHT_PATH = Join-Path $root 'node_modules/playwright/index.mjs' }
                if (!(Test-Path -LiteralPath $env:PLAYWRIGHT_PATH -PathType Leaf)) { throw 'Run npm ci or set PLAYWRIGHT_PATH.' }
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
