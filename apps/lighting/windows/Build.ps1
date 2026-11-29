[CmdletBinding()]
param([ValidatePattern('^\.update-[0-9a-f]{32}$')][string]$StageName, [string]$BundleDirectory, [switch]$TestOnly, [switch]$RunTests)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. "$root/../../shared/powershell/InstallLocalHome.ps1"
$python = Join-Path $root '.venv\Scripts\python.exe'
$release = Join-Path $root 'dist'
$work = Join-Path $root 'build'
$buildLock = [Threading.Mutex]::new($false, 'Local\HomeLightingBuild')
$held = $false
try {
    try { $held = $buildLock.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Another lighting build is already in progress.' }
    if ($BundleDirectory) {
        $release = [IO.Path]::GetFullPath($BundleDirectory)
        $work = Join-Path $release '.work'
    }
    elseif ($StageName) { $release = Join-Path $release $StageName }
    elseif (!$TestOnly) {
        $exe = Join-Path $release 'HomeLighting\HomeLighting.exe'
        if (Get-Process -Name HomeLighting -ErrorAction SilentlyContinue | Where-Object Path -eq $exe) {
            throw 'The portable release is running. Use Update.cmd to update it.'
        }
    }

    if (!(Test-Path -LiteralPath $python)) {
        python -m venv (Join-Path $root '.venv')
        if ($LASTEXITCODE) { throw 'Could not create the Python environment.' }
    }
    & $python -m pip install -r (Join-Path $root 'requirements.txt') pyinstaller==6.22.3 pywin32==312
    if ($LASTEXITCODE) { throw 'Could not install build dependencies.' }
    Install-LocalHomePackage $python $work
    $web = Join-Path $work 'web'
    & "$root/../../scripts/Build-DeviceWeb.ps1" lighting $web
    if ($RunTests -or $TestOnly) {
        Test-HomeHubPython $python $root -WebDirectory $web
        if ($TestOnly) { return }
    }
    $version = & $python -c "import sys; sys.path.insert(0, sys.argv[1]); from run import VERSION; print(VERSION)" $root
    if ($LASTEXITCODE) { throw 'Could not read the application version.' }
    $arguments = @('--noconfirm', '--onedir', '--name', 'HomeLighting', '--paths', $root,
        '--hidden-import', 'win32timezone', '--collect-all', 'tzdata', '--collect-submodules', 'uvicorn',
        '--collect-submodules', 'websockets', '--add-data', "$web;web",
        '--distpath', $release, '--workpath', $work, '--specpath', $work, (Join-Path $root 'run.py'))
    & $python -m PyInstaller @arguments
    if ($LASTEXITCODE) { throw 'Could not build Home Lighting.' }
    $bundle = Join-Path $release 'HomeLighting'
    if (!$BundleDirectory) { Copy-Item (Join-Path $PSScriptRoot 'Install.ps1'), (Join-Path $PSScriptRoot 'Install.cmd'), (Join-Path $root 'README.md'), (Join-Path $root 'COMPATIBILITY.md') -Destination $bundle }
    Set-Content -LiteralPath (Join-Path $bundle 'release-version.txt') -Value $version -Encoding ASCII
    $licenses = Join-Path $bundle 'licenses'
    New-Item -ItemType Directory -Force -Path $licenses | Out-Null
    foreach ($metadata in Get-ChildItem (Join-Path $root '.venv\Lib\site-packages') -Directory -Filter '*.dist-info') {
        $source = Join-Path $metadata.FullName 'licenses'
        if (Test-Path $source) { Copy-Item -LiteralPath $source -Destination (Join-Path $licenses $metadata.BaseName) -Recurse -Force }
    }
    if ($BundleDirectory) { return }
    $archive = Join-Path (Join-Path $root 'dist') ('HomeLighting-{0}-win-x64.zip' -f $version)
    Compress-Archive -Path $bundle -DestinationPath $archive -Force
    Write-Output $archive
} finally {
    if ($held) { $buildLock.ReleaseMutex() }
    $buildLock.Dispose()
}
