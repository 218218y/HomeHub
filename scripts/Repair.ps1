[CmdletBinding()]
param([string]$Component = 'all')
. "$PSScriptRoot/Common.ps1"
$known = 'hub','camera','dreame','climate','lighting','switcher'
$selected = if ($Component -eq 'all') { $known } else { $Component.ToLowerInvariant().Split(',') }
foreach ($id in $selected) {
    if ($known -notcontains $id) { throw "Unknown component $id." }
}
VerifyPlatform $Platform | Out-Null
$installed = @($selected | Where-Object { Test-Path -LiteralPath (Join-Path $DataRoot "state/$_.json") -PathType Leaf })
if (!$installed.Count) { throw 'No selected components are installed.' }
StartHomeHubSupervisor
$lock = OpenHomeHubArtifacts
try {
    $doctor = $null
    $plan = foreach ($id in $installed) {
        $activeBuild = (Get-Content -LiteralPath (Join-Path $DataRoot "state/$id.json") -Raw -Encoding UTF8 | ConvertFrom-Json).active.buildId
        if ($activeBuild -cnotmatch '^[a-f0-9]{32}$') { throw "Invalid installed build ID for $id." }
        $package = Join-Path $RootDirectory "artifacts/$id-$activeBuild"
        if (!(Test-Path -LiteralPath $package -PathType Container)) {
            if (!$doctor) { $doctor = InvokeHomeHub 'doctor' | ConvertFrom-Json }
            if (@($doctor.components | Where-Object { $_.id -eq $id -and $_.releaseVerified }).Count -eq 1) { continue }
            throw "Repair needs the active package for $id ($activeBuild)."
        }
        [pscustomobject]@{ Id = $id; Package = $package }
    }
    foreach ($step in $plan) {
        $result = InvokeHomeHub 'repair' @($step.Id, $step.Package) | ConvertFrom-Json
        if ($result.restartPending) { throw "$($step.Id) code was repaired. Its restart is pending." }
        $result
    }
} finally { if ($lock) { $lock.Dispose() } }
