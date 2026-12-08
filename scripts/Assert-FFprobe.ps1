[CmdletBinding()]
param([Parameter(Mandatory)][string]$Executable)
$ErrorActionPreference = 'Stop'

# Do not stream the native process into Select-Object -First. Windows PowerShell
# can stop the upstream process before it exits and report a false failure (or
# leave a stale exit code). Read all stdout and check the actual exit first.
$versionOutput = @(& $Executable -version)
$exitCode = $LASTEXITCODE
if ($null -eq $exitCode -or $exitCode -ne 0) {
    throw "ffprobe version check failed (exit code $exitCode): $Executable"
}
if (!$versionOutput.Count -or $versionOutput[0] -cnotmatch '^ffprobe version \S+') {
    throw "ffprobe returned an unexpected version banner: $Executable"
}
$versionOutput[0]
