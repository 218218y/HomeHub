# Keep the interpreter used by all frozen Python applications aligned with CI.
function Get-HomeHubBuildPython([string]$Project) {
    $required = '3.14.10'
    $environment = Join-Path $Project '.venv'
    $python = Join-Path $environment 'Scripts/python.exe'
    if (!(Test-Path -LiteralPath $python -PathType Leaf)) {
        $base = (Get-Command python.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        $version = & $base -I -c 'import platform; print(platform.python_version())'
        if ($LASTEXITCODE -or $version -cne $required) {
            throw "Install Python $required for Windows x64 and put its python.exe on PATH before building. Found: $version"
        }
        & $base -m venv $environment | Out-Host
        if ($LASTEXITCODE) { throw "Could not create the Python build environment: $environment" }
    }
    $version = & $python -I -c 'import platform; print(platform.python_version())'
    if ($LASTEXITCODE -or $version -cne $required) {
        throw "The build environment at $environment is not Python $required (found: $version). Move that .venv directory outside the checkout and rebuild with the pinned interpreter. No files have been deleted."
    }
    return $python
}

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
