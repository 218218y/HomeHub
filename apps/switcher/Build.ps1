param([string]$BundleDirectory, [switch]$TestOnly, [switch]$RunTests)
$ErrorActionPreference = 'Stop'
if (!$TestOnly -and !$BundleDirectory) { throw 'Set BundleDirectory.' }
. "$PSScriptRoot/../../shared/powershell/InstallLocalHome.ps1"
$python = Get-HomeHubBuildPython $PSScriptRoot
& $python -m pip install -r (Join-Path $PSScriptRoot 'requirements.txt') pyinstaller==6.22.3
if ($LASTEXITCODE) { throw 'Could not install the Switcher build dependencies.' }
$work = if ($TestOnly) { Join-Path $PSScriptRoot '.venv/homehub-build' }
    else { Join-Path ([IO.Path]::GetFullPath($BundleDirectory)) '.work' }
Install-LocalHomePackage $python $work
$web = if ($TestOnly) { Join-Path $PSScriptRoot 'build/web' } else { Join-Path $work 'web' }
& "$PSScriptRoot/../../scripts/Build-DeviceWeb.ps1" switcher $web
if ($RunTests -or $TestOnly) {
    Test-HomeHubPython $python $PSScriptRoot -WebDirectory $web
    if ($TestOnly) { return }
}
$arguments = @('--noconfirm', '--clean', '--onedir', '--name', 'SwitcherLocal', '--paths', $PSScriptRoot,
    '--collect-all', 'tzdata', '--collect-submodules', 'uvicorn', '--copy-metadata', 'aioswitcher',
    '--add-data', "$web;web", '--distpath', $BundleDirectory,
    '--workpath', $work, '--specpath', $work, (Join-Path $PSScriptRoot 'run.py'))
& $python -m PyInstaller @arguments
if ($LASTEXITCODE) { throw 'Could not build Switcher.' }
