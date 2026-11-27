param([switch] $Package)
$ErrorActionPreference = 'Stop'
$profileDir = [Environment]::GetFolderPath('UserProfile')
$cargo = Get-Command cargo.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
if (!$cargo) { $cargo = Join-Path $profileDir '.cargo/bin/cargo.exe' }
if (!(Test-Path -LiteralPath $cargo -PathType Leaf)) { throw 'Install the Rust MSVC toolchain with rustup.' }
$vcLink = Get-Command link.exe -ErrorAction SilentlyContinue
if (!$env:VCToolsInstallDir -or !$vcLink) {
    $vswhere = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio/Installer/vswhere.exe'
    if (!(Test-Path -LiteralPath $vswhere)) { throw 'Install the Visual Studio C++ build tools.' }
    $vsRoot = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (!$vsRoot) { throw 'Visual Studio C++ build tools for Windows x64 were not found.' }
    $userEnvironment = @{}
    foreach ($name in 'LOCALAPPDATA','APPDATA','USERPROFILE','TEMP','TMP') {
        $userEnvironment[$name] = [Environment]::GetEnvironmentVariable($name)
    }
    try {
        & "$vsRoot/Common7/Tools/Launch-VsDevShell.ps1" -Arch amd64 -HostArch amd64 -SkipAutomaticLocation | Out-Host
    } finally {
        foreach ($name in $userEnvironment.Keys) { [Environment]::SetEnvironmentVariable($name, $userEnvironment[$name]) }
    }
}
if (!$env:npm_config_cache) { $env:npm_config_cache = Join-Path $env:TEMP 'HomeHub-npm' }
Push-Location (Split-Path $PSScriptRoot)
try {
    npm.cmd ci --no-fund
    if ($LASTEXITCODE) { throw 'npm ci failed' }
    npm.cmd run build
    if ($LASTEXITCODE) { throw 'Web build failed' }
    & $cargo build --release --locked
    if ($LASTEXITCODE) { throw 'Rust build failed' }
    if ($Package) { & (Join-Path $PSScriptRoot 'package.ps1') }
} finally { Pop-Location }
