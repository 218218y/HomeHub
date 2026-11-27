[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{40}$')][string]$SigningThumbprint,
    [Parameter(Mandatory)][string]$TimestampServer,
    [string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
& "$PSScriptRoot/Build.ps1" -Component all -SigningThumbprint $SigningThumbprint -TimestampServer $TimestampServer
& "$PSScriptRoot/Package.ps1" -OutputDirectory $OutputDirectory -SigningThumbprint $SigningThumbprint -TimestampServer $TimestampServer -TestCleanWindows
