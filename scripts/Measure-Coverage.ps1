# Measures which source lines the test suites run. It never blocks a change; see docs/development.md.
param(
    [Parameter(Mandatory)][ValidateSet('platform', 'hub', 'camera', 'python', 'dreame-engine')][string]$Suite,
    [Parameter(Mandatory)][string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$output = (New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName

switch ($Suite) {
    { $_ -in 'platform', 'hub', 'camera' } {
        & "$PSScriptRoot/Test.ps1" -Component $Suite -CoveragePath (Join-Path $output "$Suite.lcov")
    }
    'python' {
        # The tests of these applications open their pages.
        foreach ($application in 'aircare', 'lighting', 'switcher') {
            & "$PSScriptRoot/Build-DeviceWeb.ps1" -Component $application -OutputDirectory (Join-Path $root "apps/$application/build/web")
        }
        # The four applications and coverage.py share the active Python environment.
        $previous = $env:PYTHONPATH, $env:COVERAGE_FILE
        try {
            $env:PYTHONPATH = Join-Path $root 'shared/python/local_home'
            foreach ($package in 'aircare', 'climate', 'lighting', 'switcher', 'shared') {
                $folder = Join-Path $root $(if ($package -eq 'shared') { 'shared/python/local_home' } else { "apps/$package" })
                $env:COVERAGE_FILE = Join-Path $output "$package.coverage"
                Push-Location -LiteralPath $folder
                try {
                    python -m coverage run --source=. '--omit=tests/*,windows/*,build/*,.venv*/*' -m unittest discover -s tests
                    if ($LASTEXITCODE) { throw "The $package tests failed." }
                    python -m coverage lcov -o (Join-Path $output "$package.lcov")
                    if ($LASTEXITCODE) { throw "Cannot read the coverage of $package." }
                } finally { Pop-Location }
            }
        } finally { $env:PYTHONPATH, $env:COVERAGE_FILE = $previous }
    }
    'dreame-engine' {
        Push-Location -LiteralPath (Join-Path $root 'apps/dreame')
        try {
            cargo llvm-cov --locked --ignore-filename-regex '[\\/]tests\.rs$' --lcov --output-path (Join-Path $output 'dreame-engine.lcov')
            if ($LASTEXITCODE) { throw 'The Dreame engine tests failed.' }
        } finally { Pop-Location }
    }
}
