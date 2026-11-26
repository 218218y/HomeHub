[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$common = Join-Path (Split-Path -Parent $root) 'dreame\packages\local_home'
$python = Join-Path $root '.venv\Scripts\python.exe'
$release = Join-Path $root 'dist'
$work = Join-Path $root 'build'
if (!(Test-Path -LiteralPath $python)) {
    python -m venv (Join-Path $root '.venv')
    if ($LASTEXITCODE) { throw 'Could not create the Python environment.' }
}
& $python -m pip install -r (Join-Path $root 'requirements.txt') $common pyinstaller==6.22.3 pywin32==312
if ($LASTEXITCODE) { throw 'Could not install build dependencies.' }
$arguments = @('--noconfirm', '--onedir', '--name', 'HomeLighting', '--paths', $root,
    '--hidden-import', 'win32timezone', '--collect-all', 'tzdata', '--collect-submodules', 'uvicorn',
    '--collect-submodules', 'websockets', '--add-data', "$(Join-Path $root 'web');web",
    '--distpath', $release, '--workpath', $work, '--specpath', $work, (Join-Path $root 'run.py'))
& $python -m PyInstaller @arguments
if ($LASTEXITCODE) { throw 'Could not build Home Lighting.' }
$bundle = Join-Path $release 'HomeLighting'
Copy-Item (Join-Path $PSScriptRoot 'Install.ps1'), (Join-Path $PSScriptRoot 'Install.cmd'), (Join-Path $root 'README.md'), (Join-Path $root 'COMPATIBILITY.md') -Destination $bundle
$licenses = Join-Path $bundle 'licenses'
New-Item -ItemType Directory -Force -Path $licenses | Out-Null
foreach ($metadata in Get-ChildItem (Join-Path $root '.venv\Lib\site-packages') -Directory -Filter '*.dist-info') {
    $source = Join-Path $metadata.FullName 'licenses'
    if (Test-Path $source) { Copy-Item -LiteralPath $source -Destination (Join-Path $licenses $metadata.BaseName) -Recurse -Force }
}
$archive = Join-Path $release 'HomeLighting-0.2.0-win-x64.zip'
Compress-Archive -Path $bundle -DestinationPath $archive -Force
Write-Output $archive
