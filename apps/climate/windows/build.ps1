[CmdletBinding()]
param([string]$BundleDirectory, [switch]$TestOnly, [switch]$RunTests)
$ErrorActionPreference = 'Stop'
if (!$TestOnly -and !$BundleDirectory) { throw 'Set BundleDirectory.' }
. "$PSScriptRoot/../../../scripts/WorkspaceWebAccess.ps1"
$homeHubWebAccess = Open-HomeHubWebAccess ([IO.Path]::GetFullPath("$PSScriptRoot/../../.."))
try {
$project = Split-Path -Parent $PSScriptRoot
. "$project/../../shared/powershell/InstallLocalHome.ps1"
. "$project/../../scripts/Build-Dependencies.ps1"
$buildLock = [Threading.Mutex]::new($false, 'Local\TadiranClimateBuild')
$held = $false
function CheckExit { if ($LASTEXITCODE -ne 0) { throw "Build step exited with $LASTEXITCODE" } }
Push-Location $project
try {
    try { $held = $buildLock.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Another climate build is already in progress.' }
    $python = Get-HomeHubBuildPython $project
    if ($RunTests -or $TestOnly) {
        Test-HomeHubPython $python $project
        if ($TestOnly) { return }
    }
    $release = [IO.Path]::GetFullPath($BundleDirectory)
    $work = Join-Path $release '.work'
    $version = & $python -c 'from backend.app import VERSION; print(VERSION)'
    CheckExit
    Restore-HomeHubNpm
    & npm.cmd run build
    CheckExit
    $freeze = @(
        '--noconfirm', '--clean', '--onedir', '--name', 'TadiranClimate', '--paths', $project,
        '--collect-all', 'tzdata', '--collect-submodules', 'uvicorn',
        '--collect-submodules', 'websockets', '--add-data', "$(Join-Path $project 'dist/web');dist/web",
        '--distpath', $release, '--workpath', $work, '--specpath', $work,
        (Join-Path $project 'run.py')
    )
    & $python -m PyInstaller @freeze
    CheckExit
    $bundle = Join-Path $release 'TadiranClimate'
    Set-Content -LiteralPath (Join-Path $bundle 'release-version.txt') -Value $version -Encoding ASCII
    $licenses = Join-Path $bundle 'licenses'
    New-Item -ItemType Directory -Force -Path $licenses | Out-Null
    Copy-Item "$project/backend/ewpe/LICENSE" (Join-Path $licenses 'EWPE-Smart-MIT.txt')
    Copy-Item 'licenses/Heebo-OFL.txt','licenses/Lucide.txt','licenses/React-MIT.txt' -Destination $licenses
    $sitePackages = Join-Path (Split-Path -Parent (Split-Path -Parent $python)) 'Lib/site-packages'
    foreach ($meta in Get-ChildItem -Path $sitePackages -Directory -Filter '*.dist-info') {
        if (Test-Path (Join-Path $meta.FullName 'licenses')) {
            Copy-Item (Join-Path $meta.FullName 'licenses') -Destination (Join-Path $licenses $meta.BaseName) -Recurse
        }
    }
}
finally {
    if ($held) { $buildLock.ReleaseMutex() }
    $buildLock.Dispose()
    Pop-Location
}
} finally {
    if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() }
}
