function Get-HomeHubTestReporter([string]$Path) {
    $reporter = [Uri]::new((Join-Path $PSScriptRoot 'node-test-report.mjs')).AbsoluteUri
    '--test-reporter=spec', "--test-reporter=$reporter", '--test-reporter-destination=stdout',
        "--test-reporter-destination=$([IO.Path]::GetFullPath($Path))"
}

function Invoke-HomeHubNodeTests([string]$NodeBinary, [string[]]$Arguments) {
    # Node writes UTF-8 when Windows PowerShell captures the test output in a pipeline.
    $encoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        & $NodeBinary --test @Arguments
    } finally { [Console]::OutputEncoding = $encoding }
}
