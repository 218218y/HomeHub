param(
    [Parameter(Mandatory)][string]$InstallRoot,
    [Parameter(Mandatory)][string]$DataRoot
)
$ErrorActionPreference = 'Stop'
$env:HOMEHUB_INSTALL = $InstallRoot
$env:HOMEHUB_DATA = $DataRoot
$native = Join-Path $PSScriptRoot 'HomeHub-Job.exe'
if (!(Test-Path -LiteralPath $native -PathType Leaf)) { throw 'The compiled HomeHub job host is missing.' }
$start = New-Object Diagnostics.ProcessStartInfo
$start.FileName = $native
$start.WorkingDirectory = $PSScriptRoot
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$process = [Diagnostics.Process]::Start($start)
try {
    $process.WaitForExit()
    exit $process.ExitCode
} finally { $process.Dispose() }
