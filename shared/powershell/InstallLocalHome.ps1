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
