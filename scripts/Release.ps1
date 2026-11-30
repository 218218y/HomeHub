[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{40}$')][string]$SigningThumbprint,
    [Parameter(Mandatory)][string]$TimestampServer,
    [string]$OutputDirectory,
    [string]$NodeBinary,
    [string]$Go2RtcBinary,
    [Parameter(Mandatory)][string]$QualityReport
)
$ErrorActionPreference = 'Stop'
$build = @{ Component='all'; SigningThumbprint=$SigningThumbprint; TimestampServer=$TimestampServer }
if ($NodeBinary) { $build.NodeBinary = $NodeBinary }
if ($Go2RtcBinary) { $build.Go2RtcBinary = $Go2RtcBinary }
& "$PSScriptRoot/Build.ps1" @build
& "$PSScriptRoot/Package.ps1" -OutputDirectory $OutputDirectory -SigningThumbprint $SigningThumbprint `
    -TimestampServer $TimestampServer -QualityReport $QualityReport -TestCleanWindows
