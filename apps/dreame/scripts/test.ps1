$ErrorActionPreference = 'Stop'
# Use the same locked release-profile test path as HomeHub packaging.
& "$PSScriptRoot/build.ps1" -TestOnly
