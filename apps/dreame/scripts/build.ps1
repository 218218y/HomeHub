param([switch] $Package, [switch] $TestOnly, [switch] $RunTests, [string]$BuildWorkDirectory)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/../../../scripts/WorkspaceWebAccess.ps1"
$homeHubWebAccess = Open-HomeHubWebAccess ([IO.Path]::GetFullPath("$PSScriptRoot/../../.."))
try {
$profileDir = [Environment]::GetFolderPath('UserProfile')
$cargo = Get-Command cargo.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
if (!$cargo) { $cargo = Join-Path $profileDir '.cargo/bin/cargo.exe' }
if (!(Test-Path -LiteralPath $cargo -PathType Leaf)) { throw 'Install the Rust MSVC toolchain with rustup.' }
$originalEnvironment = [Environment]::GetEnvironmentVariables('Process')
$target = 'x86_64-pc-windows-msvc'
$work = if ($BuildWorkDirectory) { [IO.Path]::GetFullPath($BuildWorkDirectory) }
Push-Location (Split-Path $PSScriptRoot)
try {
    if (!$env:npm_config_cache) { $env:npm_config_cache = Join-Path $env:TEMP 'HomeHub-npm' }
    npm.cmd ci --no-fund
    if ($LASTEXITCODE) { throw 'npm ci failed' }
    npm.cmd run build
    if ($LASTEXITCODE) { throw 'Web build failed' }
    $vcLink = Get-Command link.exe -ErrorAction SilentlyContinue
    if (!$env:VCToolsInstallDir -or !$vcLink) {
        $vswhere = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio/Installer/vswhere.exe'
        if (!(Test-Path -LiteralPath $vswhere)) { throw 'Install the Visual Studio C++ build tools.' }
        $vsRoot = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if (!$vsRoot) { throw 'Visual Studio C++ build tools for Windows x64 were not found.' }
        & "$vsRoot/Common7/Tools/Launch-VsDevShell.ps1" -Arch amd64 -HostArch amd64 -SkipAutomaticLocation | Out-Host
        foreach ($name in 'LOCALAPPDATA','APPDATA','USERPROFILE','TEMP','TMP','CARGO_HOME','RUSTUP_HOME') {
            [Environment]::SetEnvironmentVariable($name, $originalEnvironment[$name], 'Process')
        }
    }
    if ($work) {
        $env:CARGO_TARGET_DIR = $work
        $env:CARGO_INCREMENTAL = '0'
        $env:CARGO_PROFILE_TEST_DEBUG = '0'
    }
    if ($RunTests -or $TestOnly) {
        if (!$env:DREAME_TEST_BROWSER) {
            $edge = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft/Edge/Application/msedge.exe'
            if (Test-Path -LiteralPath $edge) { $env:DREAME_TEST_BROWSER = $edge }
        }
        npm.cmd test
        if ($LASTEXITCODE) { throw 'Dreame browser tests failed.' }
        & $cargo test --locked --target $target
        if ($LASTEXITCODE) { throw 'Dreame Rust tests failed.' }
        if ($TestOnly) { return }
    }
    & $cargo build --release --locked --target $target
    if ($LASTEXITCODE) { throw 'Rust build failed' }
    $cargoTarget = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path (Get-Location) 'target' }
    $engine = Join-Path $cargoTarget "$target/release/DreameBridge.exe"
    $dependencies = & link.exe /dump /dependents $engine
    if ($LASTEXITCODE -or ($dependencies -match '^\s*(?:vcruntime|msvcp)\w*\.dll\s*$')) {
        throw 'Dreame still depends on a separately installed Visual C++ runtime.'
    }
    $standalone = Join-Path (Get-Location) 'target/release'
    New-Item -ItemType Directory -Path $standalone -Force | Out-Null
    Copy-Item -LiteralPath $engine -Destination $standalone -Force
    if ($Package) { & (Join-Path $PSScriptRoot 'package.ps1') }
} finally {
    foreach ($name in [Environment]::GetEnvironmentVariables('Process').Keys) {
        if (!$originalEnvironment.Contains($name)) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
    }
    foreach ($name in $originalEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $originalEnvironment[$name], 'Process')
    }
    Pop-Location
}
} finally {
    if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() }
}
