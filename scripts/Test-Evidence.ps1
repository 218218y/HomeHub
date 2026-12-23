function Get-HomeHubTestReporter([string]$Path) {
    $reporter = [Uri]::new((Join-Path $PSScriptRoot 'node-test-report.mts')).AbsoluteUri
    '--test-reporter=spec', "--test-reporter=$reporter", '--test-reporter-destination=stdout',
        "--test-reporter-destination=$([IO.Path]::GetFullPath($Path))"
}

# Includes the processes that a test starts. Used by Measure-Coverage.ps1.
function Get-HomeHubCoverageReporter([string]$Path) {
    '--experimental-test-coverage', '--test-coverage-exclude=**/tests/**', '--test-coverage-exclude=**/*.test.mjs',
        '--test-reporter=spec', '--test-reporter-destination=stdout',
        '--test-reporter=lcov', "--test-reporter-destination=$([IO.Path]::GetFullPath($Path))"
}

function Invoke-HomeHubNodeTests([string]$NodeBinary, [string[]]$Arguments) {
    # Node writes UTF-8 when Windows PowerShell captures the test output in a pipeline.
    $encoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        & $NodeBinary --test @Arguments
    } finally { [Console]::OutputEncoding = $encoding }
}

# Build and CI must exercise the same real decoder. The caller owns and
# removes the private workspace; the pinned archive cache is shared.
function Invoke-HomeHubCameraNodeTests([string]$NodeBinary, [string[]]$Arguments, [string]$WorkDirectory) {
    $tools = Join-Path $WorkDirectory 'camera-test-tools'
    $null = New-Item -ItemType Directory -Path $tools
    $localTools = Join-Path ([IO.Path]::GetTempPath()) "HomeHub-Node-$((ReadHomeHubRegistry).node.version)"
    $decoder = & "$PSScriptRoot/Provision-FFprobe.ps1" -DecoderOnly -WorkDirectory $tools -LocalToolDirectory $localTools
    $previous = [Environment]::GetEnvironmentVariable('HOMEHUB_TEST_FFMPEG', 'Process')
    try {
        [Environment]::SetEnvironmentVariable('HOMEHUB_TEST_FFMPEG', $decoder, 'Process')
        Invoke-HomeHubNodeTests $NodeBinary $Arguments
        if ($LASTEXITCODE -ne 0) { throw "Camera JavaScript tests failed (exit code $LASTEXITCODE)." }
    } finally {
        [Environment]::SetEnvironmentVariable('HOMEHUB_TEST_FFMPEG', $previous, 'Process')
    }
}
