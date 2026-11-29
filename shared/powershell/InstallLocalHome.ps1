function Install-LocalHomePackage([string]$Python, [string]$WorkDirectory) {
    $source = Join-Path $PSScriptRoot '../python/local_home'
    $staging = Join-Path $WorkDirectory 'local-home'
    $package = Join-Path $staging 'local_home'
    New-Item -ItemType Directory -Path $package -Force | Out-Null
    Copy-Item -LiteralPath "$source/pyproject.toml" -Destination $staging -Force
    Copy-Item -Path "$source/local_home/*.py" -Destination $package -Force
    & $Python -m pip install $staging
    if ($LASTEXITCODE) { throw 'Could not install the shared local_home package.' }
}

function Test-HomeHubPython([string]$Python, [string]$Project, [string]$WebDirectory) {
    $previousWebDirectory = $env:HOMEHUB_TEST_WEB
    Push-Location $Project
    try {
        if ($WebDirectory) { $env:HOMEHUB_TEST_WEB = (Resolve-Path -LiteralPath $WebDirectory).Path }
        & $Python -m pip install httpx==0.28.1
        if ($LASTEXITCODE) { throw 'Could not install Python test dependencies.' }
        & $Python -m unittest discover -s tests
        if ($LASTEXITCODE) { throw 'Python application tests failed.' }
    } finally {
        $env:HOMEHUB_TEST_WEB = $previousWebDirectory
        Pop-Location
    }
}
