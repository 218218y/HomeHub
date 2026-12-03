[CmdletBinding()]
param([ValidatePattern('^\.update-[0-9a-f]{32}$')][string]$StageName, [string]$BundleDirectory, [switch]$TestOnly, [switch]$RunTests)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/../../../scripts/WorkspaceWebAccess.ps1"
$homeHubWebAccess = Open-HomeHubWebAccess ([IO.Path]::GetFullPath("$PSScriptRoot/../../.."))
try {
$project = Split-Path -Parent $PSScriptRoot
. "$project/../../shared/powershell/InstallLocalHome.ps1"
$python = Join-Path $project '.venv/Scripts/python.exe'
$release = Join-Path $project 'dist/release'
$work = Join-Path $project 'build'
$buildLock = [Threading.Mutex]::new($false, 'Local\TadiranClimateBuild')
$held = $false
function CheckExit { if ($LASTEXITCODE -ne 0) { throw "Build step exited with $LASTEXITCODE" } }
Push-Location $project
try {
    try { $held = $buildLock.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Another climate build is already in progress.' }
    if ($BundleDirectory) {
        $release = [IO.Path]::GetFullPath($BundleDirectory)
        $work = Join-Path $release '.work'
    }
    elseif ($StageName) {
        $release = Join-Path $release $StageName
    } else {
        $exe = Join-Path $release 'TadiranClimate\TadiranClimate.exe'
        if (Get-Process -Name TadiranClimate -ErrorAction SilentlyContinue | Where-Object Path -eq $exe) {
            throw 'The portable release is running. Use Update.cmd to build and update it.'
        }
    }
    if (-not (Test-Path -LiteralPath $python)) { py -3 -m venv (Join-Path $project '.venv'); CheckExit }
    & $python -m pip install -r requirements.txt pyinstaller==6.22.3
    CheckExit
    Install-LocalHomePackage $python $work
    if ($RunTests -or $TestOnly) {
        Test-HomeHubPython $python $project
        if ($TestOnly) { return }
    }
    $version = & $python -c 'from backend.app import VERSION; print(VERSION)'
    CheckExit
    & npm.cmd ci --prefer-offline --no-audit --no-fund
    CheckExit
    & npm.cmd run build
    CheckExit
    $freeze = @(
        '--noconfirm', '--clean', '--onedir', '--name', 'TadiranClimate', '--paths', $project,
        '--hidden-import', 'win32timezone', '--collect-all', 'tzdata', '--collect-submodules', 'uvicorn',
        '--collect-submodules', 'websockets', '--add-data', "$(Join-Path $project 'dist/web');dist/web",
        '--distpath', $release, '--workpath', $work, '--specpath', $work,
        (Join-Path $project 'run.py')
    )
    & $python -m PyInstaller @freeze
    CheckExit
    $bundle = Join-Path $release 'TadiranClimate'
    $deliverables = @("$PSScriptRoot/install.ps1", "$PSScriptRoot/Install.cmd", "$PSScriptRoot/Uninstall.cmd", "$project/README.md", "$project/RESEARCH.md")
    if (!$BundleDirectory) { Copy-Item $deliverables -Destination $bundle }
    Set-Content -LiteralPath (Join-Path $bundle 'release-version.txt') -Value $version -Encoding ASCII
    $licenses = Join-Path $bundle 'licenses'
    New-Item -ItemType Directory -Force -Path $licenses | Out-Null
    Copy-Item "$project/backend/ewpe/LICENSE" (Join-Path $licenses 'EWPE-Smart-MIT.txt')
    Copy-Item 'licenses/Heebo-OFL.txt','licenses/Lucide.txt','licenses/React-MIT.txt' -Destination $licenses
    $sitePackages = Join-Path $project '.venv/Lib/site-packages'
    foreach ($meta in Get-ChildItem -Path $sitePackages -Directory -Filter '*.dist-info') {
        if (Test-Path (Join-Path $meta.FullName 'licenses')) {
            Copy-Item (Join-Path $meta.FullName 'licenses') -Destination (Join-Path $licenses $meta.BaseName) -Recurse
        }
    }
    if ($BundleDirectory) { return }
    New-Item -ItemType Directory -Force artifacts | Out-Null
    Compress-Archive -Path $bundle -DestinationPath ("artifacts/TadiranSmartClimate-{0}-win-x64.zip" -f $version) -Force
}
finally {
    if ($held) { $buildLock.ReleaseMutex() }
    $buildLock.Dispose()
    Pop-Location
}
} finally {
    if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() }
}
