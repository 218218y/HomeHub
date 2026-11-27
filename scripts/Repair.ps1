[CmdletBinding()]
param([string]$Component = 'all')
. "$PSScriptRoot/Common.ps1"
$known = 'hub','camera','dreame','climate','lighting','switcher'
$selected = if ($Component -eq 'all') { $known } else { $Component.ToLowerInvariant().Split(',') }
foreach ($id in $selected) {
    if ($known -notcontains $id) { throw "Unknown component $id." }
}
$lock = OpenHomeHubArtifacts
try {
  WithPlatformLock {
    if (![IO.File]::Exists($PlatformPointer)) { throw 'No versioned HomeHub installation was found.' }
    $activePlatform = [IO.File]::ReadAllText($PlatformPointer).Trim()
    $valid = try { (VerifyPlatform $Platform) -eq $activePlatform } catch { $false }
    if (!$valid) {
        $source = if ($activePlatform -cmatch '^[a-f0-9]{32}$') { Join-Path $RootDirectory "artifacts/platform-$activePlatform" }
        if (!$source -or !(Test-Path -LiteralPath "$source/release.json" -PathType Leaf)) {
            throw 'Platform repair requires the original installer for the installed build.'
        }
        if ((VerifyPlatform $source) -ne $activePlatform) { throw 'The repair package does not match the installed Platform.' }
        WritePlatformRecord $PlatformTransaction '{"format":1,"action":"repair"}'
        try {
            StopExistingHomeHub $source
            $destination = Join-Path $InstallRoot "runtime/$activePlatform"
            $parent = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination)
            if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid Platform runtime directory.' }
            $stage = Join-Path $parent.FullName ('.repair-' + [guid]::NewGuid().ToString('N'))
            $damaged = $stage + '.damaged'
            Copy-Item -LiteralPath $source -Destination $stage -Recurse
            VerifyPlatform $stage | Out-Null
            if (Test-Path -LiteralPath $destination) {
                $item = Get-Item -LiteralPath $destination -Force
                if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid installed Platform directory.' }
                [IO.Directory]::Move($destination, $damaged)
            }
            try { [IO.Directory]::Move($stage, $destination) }
            catch {
                if ([IO.Directory]::Exists($damaged) -and ![IO.Directory]::Exists($destination)) { [IO.Directory]::Move($damaged, $destination) }
                throw
            }
            if ([IO.Directory]::Exists($damaged)) {
                $old = Get-Item -LiteralPath $damaged -Force
                if ($old.Parent.FullName -eq $parent.FullName -and $old.Name -cmatch '^\.repair-[a-f0-9]{32}\.damaged$' -and
                    !($old.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
                    !@(Get-ChildItem -LiteralPath $old.FullName -Force | Where-Object { $_.PSIsContainer -or ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) }).Count) {
                    Remove-Item -LiteralPath $old.FullName -Recurse -Force
                }
            }
            $script:Platform = $destination
            $script:Node = Join-Path $Platform 'node.exe'
        } finally { [IO.File]::Delete($PlatformTransaction) }
    }
    CopyLaunchers
    $installed = @($selected | Where-Object { Test-Path -LiteralPath (Join-Path $DataRoot "state/$_.json") -PathType Leaf })
    if (!$installed.Count) { return }
    StartHomeHubSupervisor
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
  }
} finally { if ($lock) { $lock.Dispose() } }
