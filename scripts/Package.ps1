[CmdletBinding()]
param([string]$OutputDirectory, [string]$SigningThumbprint, [string]$TimestampServer, [switch]$TestCleanWindows,
      [string]$QualityReport)
. "$PSScriptRoot/Common.ps1"
. "$PSScriptRoot/WorkspaceStorage.ps1"
. "$PSScriptRoot/Test-Evidence.ps1"
$registry = ReadHomeHubRegistry
if (!$OutputDirectory) { $OutputDirectory = Join-Path $RootDirectory 'artifacts' }
$destination = [IO.Path]::GetFullPath($OutputDirectory)
$defaultOutput = $destination.TrimEnd('\') -eq [IO.Path]::GetFullPath((Join-Path $RootDirectory 'artifacts'))
New-Item -ItemType Directory -Path $destination -Force | Out-Null
$stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
$unique = [guid]::NewGuid().ToString('N').Substring(0,8)
$stage = Join-Path $destination ".distribution-$unique"
$bundle = Join-Path $stage 'HomeHub'
$archive = Join-Path $destination "HomeHub-Windows-x64-$stamp-$unique.zip"
$installerDirectory = Join-Path $destination "HomeHub-Windows-x64-$stamp-$unique"
$installer = Join-Path $installerDirectory 'HomeHub-Setup.exe'
$certificate = $null
$publisherPin = $null
$componentSignatures = @{}
$components = [ordered]@{}
$strictSource = [bool]($SigningThumbprint -or $QualityReport)
$expectedCommit = $null
$productionSource = $null
if ($strictSource) {
    $expectedCommit = & git -C $RootDirectory rev-parse HEAD
    if ($LASTEXITCODE -or $expectedCommit -cnotmatch '^[a-f0-9]{40}$') {
        throw 'Could not identify the source checkout for this distribution.'
    }
}
if ($SigningThumbprint) {
    if (!$QualityReport) { throw 'Signed distributions require complete CI evidence for the source commit. Supply -QualityReport.' }
    $certificate = Get-Item -LiteralPath "Cert:/CurrentUser/My/$SigningThumbprint"
    if (!$certificate.HasPrivateKey) { throw 'The signing certificate has no private key.' }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $publisherPin = [BitConverter]::ToString($sha.ComputeHash($certificate.RawData)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
try {
    New-Item -ItemType Directory -Path "$bundle/artifacts","$bundle/scripts" -Force | Out-Null
    $sourceLock = OpenHomeHubArtifacts
    try {
        foreach ($id in @('platform') + @($registry.apps.PSObject.Properties.Name)) {
            $package = PackagePath $id
            $name = Split-Path -Leaf $package
            Copy-Item -LiteralPath $package -Destination "$bundle/artifacts" -Recurse
            [IO.File]::WriteAllText("$bundle/artifacts/$id.latest", $name)
            $manifest = Get-Content -LiteralPath "$bundle/artifacts/$name/release.json" -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($strictSource -and $manifest.commit -cne $expectedCommit) {
                throw "The latest $id package is from commit $($manifest.commit), but this checkout is $expectedCommit. Finish Build.ps1 -Component all before packaging."
            }
            $evidence = $manifest.verification
            if ($manifest.testsPassed -ne $true -or $evidence.format -ne 1 -or $evidence.status -ne 'passed' -or
                $evidence.runId -cne $manifest.buildId -or $evidence.sourceSha256 -cnotmatch '^[a-f0-9]{64}$' -or !$evidence.suites.Count) {
                throw "Build and test $id with source verification before packaging it."
            }
            if ($strictSource) {
                $origin = $manifest.commit + '/' + $evidence.sourceSha256
                if ($manifest.dirty -or ($productionSource -and $origin -cne $productionSource)) {
                    throw 'Release evidence requires component builds from the same clean checkout.'
                }
                $productionSource = $origin
            }
            $manifestPath = Join-Path "$bundle/artifacts/$name" 'release.json'
            $components[$id] = [ordered]@{ buildId=$manifest.buildId; commit=$manifest.commit; dirty=$manifest.dirty;
                manifestSha256=(FileDigest $manifestPath).ToLowerInvariant(); verification=$evidence }
            if ((Test-Path -LiteralPath "$manifestPath.p7s" -PathType Leaf) -ne [bool]$certificate) {
                throw "Build $id again using the requested signing mode."
            }
            if ($id -eq 'platform') {
                VerifyPlatform "$bundle/artifacts/$name" $publisherPin | Out-Null
                $verifyNode = "$bundle/artifacts/$name/node.exe"
                Copy-Item -LiteralPath "$bundle/artifacts/$name/HomeHub.exe","$bundle/artifacts/$name/HomeHub-Updater.exe" -Destination $bundle
            } else {
                ConfirmHomeHubPublisher $manifestPath (FileDigest $manifestPath) $publisherPin
                & $verifyNode --no-warnings "$RootDirectory/platform/verify-package.mjs" "$bundle/artifacts/$name" $id --build-integrity
                if ($LASTEXITCODE) { throw "Package validation failed for $id." }
            }
            if ($id -in 'platform','camera') {
                $reportPath = "$bundle/artifacts/$name/test-results.json"
                if (!(Test-Path -LiteralPath $reportPath -PathType Leaf) -or $evidence.report.format -ne 2) {
                    throw "Rebuild $id with its verified test report."
                }
                $report = & $verifyNode "$RootDirectory/platform/build-evidence.mjs" --test-report $reportPath $id | ConvertFrom-Json
                if ($LASTEXITCODE -or $report.sha256 -cne $evidence.report.sha256 -or $evidence.report.suite -cne $id) {
                    throw "The verified test report for $id does not match the manifest."
                }
            }
            if ($certificate) { $componentSignatures["$manifestPath.p7s"] = [IO.File]::ReadAllBytes("$manifestPath.p7s") }
        }
    } finally { if ($sourceLock) { $sourceLock.Dispose() } }
    $evidenceTool = "$RootDirectory/platform/build-evidence.mjs"
    $sourceSnapshot = "$stage/distribution-source.json"
    & $verifyNode $evidenceTool $sourceSnapshot
    if ($LASTEXITCODE) { throw 'Could not capture the distribution source.' }
    $installerSource = Get-Content -LiteralPath $sourceSnapshot -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($strictSource -and ($installerSource.dirty -or
        "$($installerSource.commit)/$($installerSource.sourceSha256)" -cne $productionSource)) {
        throw 'The installer and component packages require the same clean checkout.'
    }
    $sourceQuality = $null
    if ($QualityReport) {
        $qualityFile = Join-Path $bundle 'source-ci.json'
        Copy-Item -LiteralPath $QualityReport -Destination $qualityFile
        $sourceQuality = & $verifyNode $evidenceTool --quality-report $qualityFile $installerSource.commit | ConvertFrom-Json
        if ($LASTEXITCODE -or !$sourceQuality) { throw 'Source CI verification failed.' }
    }
    Copy-Item -LiteralPath "$RootDirectory/Install.cmd","$RootDirectory/Start.cmd","$RootDirectory/Update.cmd","$RootDirectory/Manage.cmd","$RootDirectory/README.md","$RootDirectory/docs" -Destination $bundle -Recurse
    Copy-Item -LiteralPath "$PSScriptRoot/Install.ps1","$PSScriptRoot/Common.ps1","$PSScriptRoot/Update.ps1","$PSScriptRoot/Manage.ps1","$PSScriptRoot/Uninstall.ps1","$PSScriptRoot/Repair.ps1" -Destination "$bundle/scripts"
    Copy-Item -LiteralPath "$RootDirectory/windows/DistributionTrust.cs","$RootDirectory/windows/DirectoryReplacement.cs" -Destination "$bundle/scripts"
    New-Item -ItemType Directory -Path "$bundle/config" | Out-Null
    Copy-Item -LiteralPath "$RootDirectory/config/apps.json","$RootDirectory/config/lan.example.json","$RootDirectory/config/backup-policy.example.json" -Destination "$bundle/config"
    # Synthetic lifecycle builds reseal tampered and crashing fixtures in a development installation.
    # Restore verified signatures before creating the release ZIP and running signed Setup acceptance.
    try {
        foreach ($signature in $componentSignatures.Keys) { [IO.File]::Delete($signature) }
        & "$PSScriptRoot/Test.ps1" -Component lifecycle -Distribution $bundle -NodeBinary $verifyNode -ReportPath "$bundle/lifecycle-results.json" | Out-Host
    } finally {
        foreach ($signature in $componentSignatures.Keys) { [IO.File]::WriteAllBytes($signature, $componentSignatures[$signature]) }
    }
    $lifecycleReport = & $verifyNode $evidenceTool --test-report "$bundle/lifecycle-results.json" lifecycle | ConvertFrom-Json
    if ($LASTEXITCODE) { throw 'Distribution lifecycle results are incomplete.' }
    $record = [ordered]@{ format=1; build="$stamp-$unique"; lifecycle='passed'; installerSource=$installerSource;
        lifecycleReport=$lifecycleReport; components=$components }
    if ($sourceQuality) { $record.sourceQuality = $sourceQuality }
    [IO.File]::WriteAllText((Join-Path $bundle 'build-verification.json'), ($record | ConvertTo-Json -Depth 10))
    $archiveCandidate = Join-Path $stage 'distribution.zip'
    & tar.exe -a -cf $archiveCandidate -C $stage HomeHub
    if ($LASTEXITCODE) { throw 'Could not create HomeHub distribution.' }
    $digest = (FileDigest $archiveCandidate).ToLowerInvariant()
    [IO.File]::WriteAllText("$archiveCandidate.sha256", "$digest  distribution.zip" + [Environment]::NewLine)
    if ($certificate) { SignHomeHubDigest $archiveCandidate $certificate }
    & "$RootDirectory/windows/Build.ps1" -OutputDirectory $stage -SetupPayload $archiveCandidate
    $candidate = Join-Path $stage 'HomeHub-Setup.exe'
    if ($certificate) { SignHomeHubExecutable $candidate $certificate $TimestampServer }
    $setupReportPath = "$stage/setup-results.json"
    $setupReporter = @(Get-HomeHubTestReporter $setupReportPath)
    $setupEnvironment = [ordered]@{ HOMEHUB_SETUP_FIXTURE=$candidate; HOMEHUB_SETUP_ARCHIVE=$archiveCandidate;
        HOMEHUB_SETUP_PUBLISHER=$publisherPin }
    $oldSetupEnvironment = @{}
    try {
        foreach ($key in $setupEnvironment.Keys) {
            $oldSetupEnvironment[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
            [Environment]::SetEnvironmentVariable($key, $setupEnvironment[$key], 'Process')
        }
        & $verifyNode --test @setupReporter "$RootDirectory/tests/setup.test.mjs" | Out-Host
        if ($LASTEXITCODE) { throw 'Mandatory Setup acceptance test failed.' }
    } finally {
        foreach ($key in $oldSetupEnvironment.Keys) { [Environment]::SetEnvironmentVariable($key, $oldSetupEnvironment[$key], 'Process') }
    }
    $setupReport = & $verifyNode $evidenceTool --test-report $setupReportPath setup | ConvertFrom-Json
    if ($LASTEXITCODE) { throw 'Setup results are incomplete.' }
    $setupHash = (FileDigest $candidate).ToLowerInvariant()
    [IO.File]::WriteAllText("$candidate.sha256", "$setupHash  HomeHub-Setup.exe" + [Environment]::NewLine)
    if ($TestCleanWindows) {
        $sandboxOptions = @{Installer=$candidate}
        if ($publisherPin) { $sandboxOptions.PublisherPin = $publisherPin }
        & "$PSScriptRoot/Test-CleanWindows.ps1" @sandboxOptions | Out-Host
    }
    $finalSource = "$stage/distribution-source-final.json"
    & $verifyNode $evidenceTool $finalSource
    if ($LASTEXITCODE -or (FileDigest $sourceSnapshot) -ne (FileDigest $finalSource)) {
        throw 'The installer source changed during the distribution build.'
    }
    $setupVerification = [ordered]@{ format=1; build=$record.build; installerSha256=$setupHash; archiveSha256=$digest;
        source=$installerSource; report=$setupReport; cleanWindows=[bool]$TestCleanWindows; authenticode=[bool]$certificate }
    $publicationLock = if ($defaultOutput) { OpenHomeHubArtifacts -Write }
    try {
        New-Item -ItemType Directory -Path $installerDirectory | Out-Null
        Move-Item -LiteralPath $candidate -Destination $installer
        Move-Item -LiteralPath "$candidate.sha256" -Destination "$installer.sha256"
        Move-Item -LiteralPath $setupReportPath -Destination (Join-Path $installerDirectory 'setup-results.json')
        [IO.File]::WriteAllText((Join-Path $installerDirectory 'setup-verification.json'), ($setupVerification | ConvertTo-Json -Depth 8))
        if ($TestCleanWindows) { Set-Content -LiteralPath "$installerDirectory/clean-windows.passed" -Value $setupHash -Encoding ASCII }
        if ($certificate) { Set-Content -LiteralPath "$installerDirectory/authenticode.passed" -Value $setupHash -Encoding ASCII }
        Move-Item -LiteralPath $archiveCandidate -Destination $archive
        [IO.File]::WriteAllText("$archive.sha256", "$digest  $(Split-Path -Leaf $archive)" + [Environment]::NewLine)
        if ($certificate) { Move-Item -LiteralPath "$archiveCandidate.p7s" -Destination "$archive.p7s" }
        if ($defaultOutput) {
            try {
                Clear-DistributionArtifacts -Apply | Out-Host
                Clear-WorkspaceBuildStages '^\.distribution-[a-f0-9]{8}$' ([DateTime]::UtcNow.AddHours(-24)) -Apply | Out-Host
            }
            catch { Write-Warning "Could not prune previous distributions. $($_.Exception.Message)" }
        }
    } finally { if ($publicationLock) { $publicationLock.Dispose() } }
    try { Clear-WorkspaceTestArtifacts ([DateTime]::UtcNow.AddHours(-24)) -Apply | Out-Host }
    catch { Write-Warning "Could not remove old test workspaces. $($_.Exception.Message)" }
    Write-Output $archive, $installer
} finally {
    if (Test-Path -LiteralPath $stage) {
        $scratch = Get-Item -LiteralPath $stage
        if ($scratch.Parent.FullName -eq $destination -and $scratch.Name -ceq ".distribution-$unique" -and
            !($scratch.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Remove-Item -LiteralPath $scratch.FullName -Recurse -Force
        }
    }
}
