[CmdletBinding()]
param([string]$BundleDirectory, [switch]$TestOnly, [switch]$RunTests, [switch]$PrepareWeb)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. "$root/shared/powershell/InstallLocalHome.ps1"
$python = Get-HomeHubBuildPython $PSScriptRoot
$output = if ($BundleDirectory) { [IO.Path]::GetFullPath($BundleDirectory) } else { Join-Path $PSScriptRoot 'build' }
$work = Join-Path $output '.work'
$web = Join-Path $output 'web'
& "$root/scripts/Build-DeviceWeb.ps1" -Component aircare -OutputDirectory $web
if ($RunTests -or $TestOnly) { Test-HomeHubPython $python $PSScriptRoot -WebDirectory $web }
if ($TestOnly -or $PrepareWeb) { return }

$options = @('--noconfirm', '--onedir', '--name', 'AirCare', '--paths', $PSScriptRoot,
    '--collect-submodules', 'uvicorn', '--add-data', "$web;web", '--distpath', $output,
    '--workpath', $work, '--specpath', $work, (Join-Path $PSScriptRoot 'run.py'))
& $python -m PyInstaller @options
if ($LASTEXITCODE) { throw 'Could not freeze AirCare.' }
$licenses = Join-Path $output 'AirCare/licenses'
$null = New-Item -ItemType Directory -Path $licenses -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Xiaomi-cloud-tokens-extractor-LICENSE.txt') -Destination $licenses
foreach ($metadata in Get-ChildItem -LiteralPath (Join-Path (Split-Path -Parent (Split-Path -Parent $python)) 'Lib/site-packages') -Directory -Filter '*.dist-info') {
    $path = Join-Path $metadata.FullName 'licenses'
    if (Test-Path -LiteralPath $path -PathType Container) {
        Copy-Item -LiteralPath $path -Destination (Join-Path $licenses $metadata.BaseName) -Recurse -Force
    }
}
