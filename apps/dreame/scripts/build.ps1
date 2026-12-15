param(
    [switch]$Package,
    [switch]$TestOnly,
    [switch]$RunTests,
    [string]$BuildWorkDirectory,
    [ValidateSet('All','Web','Rust')][string]$TestSuite = 'All'
)
$ErrorActionPreference = 'Stop'
if (!$TestOnly -and $TestSuite -ne 'All') { throw 'TestSuite requires -TestOnly.' }
. "$PSScriptRoot/../../../scripts/WorkspaceWebAccess.ps1"
$homeHubWebAccess = Open-HomeHubWebAccess ([IO.Path]::GetFullPath("$PSScriptRoot/../../.."))
try {
$originalEnvironment = [Environment]::GetEnvironmentVariables('Process')
$target = 'x86_64-pc-windows-msvc'
$workspace = [IO.Path]::GetFullPath("$PSScriptRoot/../../..")
. "$workspace/scripts/Build-Dependencies.ps1"
. "$workspace/scripts/Build-Cache.ps1"
Push-Location (Split-Path $PSScriptRoot)
try {
    if ($TestSuite -ne 'Rust') {
        if (!$env:CI -and !$env:npm_config_cache) { $env:npm_config_cache = Join-Path $env:TEMP 'HomeHub-npm' }
        Restore-HomeHubNpm (Get-Location).Path
        npm.cmd run build
        if ($LASTEXITCODE) { throw 'Web build failed' }
        if ($RunTests -or $TestOnly) {
            if (!$env:DREAME_TEST_BROWSER) {
                $edge = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft/Edge/Application/msedge.exe'
                if (Test-Path -LiteralPath $edge) { $env:DREAME_TEST_BROWSER = $edge }
            }
            $env:HOMEHUB_DREAME_ISOLATED_TEST = '1'
            npm.cmd run test:contracts
            if ($LASTEXITCODE) { throw 'Dreame API contract tests failed.' }
            npm.cmd test
            if ($LASTEXITCODE) { throw 'Dreame browser tests failed.' }
        }
        if ($TestSuite -eq 'Web') { return }
    }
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
        & "$vsRoot/Common7/Tools/Launch-VsDevShell.ps1" -Arch amd64 -HostArch amd64 -SkipAutomaticLocation | Out-Host
        foreach ($name in 'LOCALAPPDATA','APPDATA','USERPROFILE','TEMP','TMP','CARGO_HOME','RUSTUP_HOME') {
            [Environment]::SetEnvironmentVariable($name, $originalEnvironment[$name], 'Process')
        }
    }
    # Keep Cargo's own fingerprints and dependency outputs outside the disposable
    # package stage. A new compiler/SDK identity gets a separate cache namespace.
    $rustVersion = & $cargo --version
    if ($LASTEXITCODE) { throw 'Could not identify Cargo.' }
    $link = Get-Command link.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $rustc = Join-Path (Split-Path -Parent $cargo) 'rustc.exe'
    $compilerVersion = & $rustc -vV
    if ($LASTEXITCODE) { throw 'Could not identify the Rust toolchain.' }
    $toolchain = @($rustVersion, ($compilerVersion -join "`n"), $link.Source,
        (Get-Item -LiteralPath $link.Source).VersionInfo.FileVersion,
        $env:VCToolsInstallDir, $env:WindowsSdkDir, $env:WindowsSDKVersion, $env:LIB, $env:INCLUDE)
    $work = if ($BuildWorkDirectory) { [IO.Path]::GetFullPath($BuildWorkDirectory) }
        else { Get-HomeHubDreameCargoCache $workspace ($toolchain -join "`n") }
    $env:CARGO_TARGET_DIR = $work
    # Cargo owns invalidation. Keep release optimization unchanged; only local
    # crate incremental data may be retained, not test results or package seals.
    $env:CARGO_INCREMENTAL = if ($env:CI -or $env:HOMEHUB_FRESH_BUILD -eq '1') { '0' } else { '1' }
    if ($env:HOMEHUB_FRESH_BUILD -eq '1') {
        if ($BuildWorkDirectory) { throw 'A fresh build requires the managed Cargo cache, not a custom work directory.' }
        & $cargo clean --target-dir $work
        if ($LASTEXITCODE) { throw 'Could not clean the Dreame Cargo cache.' }
    }
    Write-Host "[dreame] Cargo target: $work (release profile)"

    if ($RunTests -or $TestOnly) {
        & $cargo test --release --locked --target $target
        if ($LASTEXITCODE) { throw 'Dreame Rust tests failed.' }
        if ($TestOnly) { return }
    }
    & $cargo build --release --locked --target $target
    if ($LASTEXITCODE) { throw 'Rust build failed' }
    $cargoTarget = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path (Get-Location) 'target' }
    $engine = Join-Path $cargoTarget "$target/release/DreameBridge.exe"
    # The managed HomeHub build also consumes this executable directly (without
    # calling package.ps1). Reject mismatched web/engine outputs before copying.
    $expectedVersion = (Get-Content -LiteralPath 'package.json' -Raw -Encoding UTF8 | ConvertFrom-Json).version
    $webManifest = Get-Content -LiteralPath 'dist/version.json' -Raw -Encoding UTF8 | ConvertFrom-Json
    $engineVersion = & $engine --version
    if ($LASTEXITCODE -ne 0 -or $engineVersion -cne $expectedVersion -or
        $webManifest.version -cne $expectedVersion -or $webManifest.apiVersion -ne 1) {
        throw "Dreame build mismatch: source=$expectedVersion, web=$($webManifest.version), engine=$engineVersion."
    }
    $dependencies = & link.exe /dump /dependents $engine
    if ($LASTEXITCODE -or ($dependencies -match '^\s*(?:vcruntime|msvcp)\w*\.dll\s*$')) {
        throw 'Dreame still depends on a separately installed Visual C++ runtime.'
    }
    $standalone = Join-Path (Get-Location) 'target/release'
    New-Item -ItemType Directory -Path $standalone -Force | Out-Null
    $destination = Join-Path $standalone 'DreameBridge.exe'
    if ([IO.Path]::GetFullPath($engine) -ne [IO.Path]::GetFullPath($destination)) {
        Copy-Item -LiteralPath $engine -Destination $destination -Force
    }
    if ($Package) { & (Join-Path $PSScriptRoot 'package.ps1') }
} finally {
    $currentEnvironment = [Environment]::GetEnvironmentVariables('Process')
    foreach ($name in $currentEnvironment.Keys) {
        if (!$originalEnvironment.Contains($name)) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
    }
    foreach ($name in $originalEnvironment.Keys) {
        $value = [string]$originalEnvironment[$name]
        if ($currentEnvironment.Contains($name) -and [string]::Equals($value, $currentEnvironment[$name], 'Ordinal')) { continue }
        if ($value.Length) {
            [Environment]::SetEnvironmentVariable($name, $value, 'Process')
            continue
        }
        # Windows PowerShell's .NET Framework removes an empty value. Git
        # treats a missing indexed config value differently from an empty one.
        if (!('HomeHubDreameBuildEnvironment' -as [type])) {
            Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class HomeHubDreameBuildEnvironment
{
    [DllImport("kernel32.dll", EntryPoint = "SetEnvironmentVariableW", ExactSpelling = true,
        CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool SetEnvironmentVariable(string name, string value);
}
'@
        }
        if (![HomeHubDreameBuildEnvironment]::SetEnvironmentVariable($name, '')) {
            throw "Could not restore the empty process variable $name."
        }
    }
    Pop-Location
}
} finally {
    if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() }
}
