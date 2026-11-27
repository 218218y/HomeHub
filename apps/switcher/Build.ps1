param([string]$BundleDirectory, [switch]$TestOnly, [switch]$RunTests)
$ErrorActionPreference = 'Stop'
if (!$TestOnly -and !$BundleDirectory) { throw 'Set BundleDirectory.' }
$python = Join-Path $PSScriptRoot '.venv/Scripts/python.exe'
if (!(Test-Path -LiteralPath $python)) {
    py -3 -m venv (Join-Path $PSScriptRoot '.venv')
    if ($LASTEXITCODE) { throw 'Could not create the Switcher build environment.' }
}
& $python -m pip install -r (Join-Path $PSScriptRoot 'requirements.txt') pyinstaller==6.22.3
if ($LASTEXITCODE) { throw 'Could not install the Switcher build dependencies.' }
if ($RunTests -or $TestOnly) {
    . "$PSScriptRoot/../../shared/powershell/InstallLocalHome.ps1"
    Test-HomeHubPython $python $PSScriptRoot
    if ($TestOnly) { return }
}
$work = Join-Path ([IO.Path]::GetFullPath($BundleDirectory)) '.work'
$arguments = @('--noconfirm', '--clean', '--onedir', '--name', 'SwitcherLocal', '--paths', $PSScriptRoot,
    '--collect-all', 'tzdata', '--collect-submodules', 'uvicorn', '--copy-metadata', 'aioswitcher',
    '--add-data', "$(Join-Path $PSScriptRoot 'web');web", '--distpath', $BundleDirectory,
    '--workpath', $work, '--specpath', $work, (Join-Path $PSScriptRoot 'run.py'))
& $python -m PyInstaller @arguments
if ($LASTEXITCODE) { throw 'Could not build Switcher.' }
