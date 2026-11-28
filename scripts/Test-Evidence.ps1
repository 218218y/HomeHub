function Get-HomeHubTestReporter([string]$Path) {
    $reporter = [Uri]::new((Join-Path $PSScriptRoot 'node-test-report.mjs')).AbsoluteUri
    '--test-reporter=spec', "--test-reporter=$reporter", '--test-reporter-destination=stdout',
        "--test-reporter-destination=$([IO.Path]::GetFullPath($Path))"
}
