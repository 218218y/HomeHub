[CmdletBinding()]
param([string]$BundleDirectory, [switch]$TestOnly, [switch]$RunTests)

$ErrorActionPreference = 'Stop'
if (!$TestOnly -and !$BundleDirectory) { throw 'Set BundleDirectory.' }
$root = Split-Path -Parent $PSScriptRoot
. "$root/../../shared/powershell/InstallLocalHome.ps1"
$release = if ($BundleDirectory) { [IO.Path]::GetFullPath($BundleDirectory) }
$work = if ($BundleDirectory) { Join-Path $release '.work' } else { Join-Path $root 'build' }
$buildLock = [Threading.Mutex]::new($false, 'Local\HomeLightingBuild')
$held = $false
try {
    try { $held = $buildLock.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Another lighting build is already in progress.' }

    $python = Get-HomeHubBuildPython $root
    $web = Join-Path $work 'web'
    & "$root/../../scripts/Build-DeviceWeb.ps1" lighting $web
    if ($RunTests -or $TestOnly) {
        Test-HomeHubPython $python $root -WebDirectory $web
        if ($TestOnly) { return }
    }
    $version = & $python -c "import sys; sys.path.insert(0, sys.argv[1]); from run import VERSION; print(VERSION)" $root
    if ($LASTEXITCODE) { throw 'Could not read the application version.' }
    $arguments = @('--noconfirm', '--onedir', '--name', 'HomeLighting', '--paths', $root,
        '--collect-all', 'tzdata', '--collect-submodules', 'uvicorn',
        '--collect-submodules', 'websockets', '--add-data', "$web;web",
        '--distpath', $release, '--workpath', $work, '--specpath', $work, (Join-Path $root 'run.py'))
    & $python -m PyInstaller @arguments
    if ($LASTEXITCODE) { throw 'Could not build Home Lighting.' }
    $bundle = Join-Path $release 'HomeLighting'
    Set-Content -LiteralPath (Join-Path $bundle 'release-version.txt') -Value $version -Encoding ASCII
    $licenses = Join-Path $bundle 'licenses'
    New-Item -ItemType Directory -Force -Path $licenses | Out-Null
    foreach ($metadata in Get-ChildItem (Join-Path (Split-Path -Parent (Split-Path -Parent $python)) 'Lib/site-packages') -Directory -Filter '*.dist-info') {
        $source = Join-Path $metadata.FullName 'licenses'
        if (Test-Path $source) { Copy-Item -LiteralPath $source -Destination (Join-Path $licenses $metadata.BaseName) -Recurse -Force }
    }
} finally {
    if ($held) { $buildLock.ReleaseMutex() }
    $buildLock.Dispose()
}
