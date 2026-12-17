[CmdletBinding()]
param([Parameter(Mandatory)][string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/Get-GoModuleDirectory.ps1"
$bundle = (Resolve-Path -LiteralPath $OutputDirectory).ProviderPath
& go -C $PSScriptRoot build -mod=readonly -trimpath -buildvcs=false -o (Join-Path $bundle 'camera-config.exe') ./config-check
if ($LASTEXITCODE) { throw 'Could not build the Camera configuration validator.' }
$yamlModule = Get-GoModuleDirectory -WorkingDirectory $PSScriptRoot -Module 'go.yaml.in/yaml/v3'
Copy-Item -LiteralPath (Join-Path $yamlModule 'LICENSE') -Destination (Join-Path $bundle 'yaml-LICENSE.txt') -Force
Copy-Item -LiteralPath (Join-Path $yamlModule 'NOTICE') -Destination (Join-Path $bundle 'yaml-NOTICE.txt') -Force
