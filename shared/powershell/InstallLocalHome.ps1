# Prepare the same verified Windows build/test environment for every frozen app.
# The helper returns one JSON-encoded absolute interpreter path; pip logs stay on stderr.
function Get-HomeHubBuildPython([string]$Project) {
    $projectPath = (Resolve-Path -LiteralPath $Project).ProviderPath
    $root = Split-Path -Parent (Split-Path -Parent $projectPath)
    $app = Split-Path -Leaf $projectPath
    $base = (Get-Command python.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    Write-Host "Preparing or verifying locked Python dependencies for $app..."
    $result = & $base -E -s "$root/scripts/Prepare-PythonBuild.py" $app
    if ($LASTEXITCODE) { throw "Could not prepare the locked Python build environment for $app." }
    $python = ($result | ConvertFrom-Json).python
    if (!(Test-Path -LiteralPath $python -PathType Leaf)) { throw 'Locked build interpreter is missing.' }
    return $python
}

function Test-HomeHubPython([string]$Python, [string]$Project, [string]$WebDirectory) {
    $previousWebDirectory = $env:HOMEHUB_TEST_WEB
    Push-Location $Project
    try {
        if ($WebDirectory) { $env:HOMEHUB_TEST_WEB = (Resolve-Path -LiteralPath $WebDirectory).Path }
        & $Python -m unittest discover -s tests
        if ($LASTEXITCODE) { throw 'Python application tests failed.' }
    } finally {
        $env:HOMEHUB_TEST_WEB = $previousWebDirectory
        Pop-Location
    }
}
