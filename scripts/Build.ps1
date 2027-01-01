[CmdletBinding()]
param(
    [string[]]$Component = @('all'),
    [string]$Go2RtcBinary = $env:HOMEHUB_GO2RTC_BINARY,
    [string]$NodeBinary,
    [string]$SigningThumbprint,
    [string]$TimestampServer,
    [switch]$UsePassedCI
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/WorkspaceWebAccess.ps1"
$homeHubWebAccess = Open-HomeHubWebAccess (Split-Path -Parent $PSScriptRoot)
try {
. "$PSScriptRoot/Common.ps1"
. "$PSScriptRoot/Build-Tools.ps1"
. "$PSScriptRoot/WorkspaceStorage.ps1"
. "$PSScriptRoot/Test-Evidence.ps1"
$root = Split-Path -Parent $PSScriptRoot
$registry = ReadHomeHubRegistry
$apps = @($registry.apps.PSObject.Properties.Name)
$components = if ($Component.Count -eq 1 -and $Component[0] -eq 'all') { @('platform') + $apps } else { @($Component) }
foreach ($id in $components) {
    if ($id -notin (@('platform') + $apps)) { throw "Unknown component $id." }
}
if ($UsePassedCI -and $SigningThumbprint) { throw 'A signed build requires local verification.' }
$requiresPinnedNode = $components -contains 'platform' -or $components -contains 'camera'
if ($requiresPinnedNode) {
    $NodeBinary = Resolve-PinnedBuildNode $registry.node $NodeBinary $Node
} elseif (!$NodeBinary) {
    $NodeBinary = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
}
$NodeBinary = (Resolve-Path -LiteralPath $NodeBinary).ProviderPath
$nodeVersion = (& $NodeBinary --version) -replace '^v', ''
if ($LASTEXITCODE) { throw "Could not read the Node.js version from $NodeBinary." }
$architecture = & $NodeBinary -p process.arch
if ($LASTEXITCODE -or $nodeVersion -notmatch '^24\.' -or $architecture -ne 'x64') { throw 'Use Node.js 24 for Windows x64.' }
if ($requiresPinnedNode -and $nodeVersion -ne $registry.node.version) {
    throw "The verified runtime reported an unexpected Node.js version: $nodeVersion. Expected $($registry.node.version)."
}
$artifactFolder = New-Item -ItemType Directory -Path (Join-Path $root 'artifacts') -Force
$artifacts = $artifactFolder.FullName
if ($artifactFolder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Build artifacts must be inside the checkout.' }
$certificate = if ($SigningThumbprint) { Get-Item -LiteralPath "Cert:/CurrentUser/My/$SigningThumbprint" }
if ($SigningThumbprint -and !$certificate.HasPrivateKey) { throw 'The signing certificate has no private key.' }

function CheckExit([string]$step) {
    if ($LASTEXITCODE) { throw "$step exited with $LASTEXITCODE." }
}
$evidenceTool = "$root/platform/build-evidence.mts"
$buildSource = & $NodeBinary $evidenceTool --source
CheckExit 'Source verification fingerprint'
$snapshot = $buildSource | ConvertFrom-Json
$ciReceipt = $null
if ($UsePassedCI -and !$snapshot.dirty -and $env:HOMEHUB_FRESH_BUILD -ne '1') {
    $receipt = & $NodeBinary --use-system-ca $evidenceTool --find-update-ci $snapshot.commit
    if ($LASTEXITCODE -eq 0 -and ($receipt | ConvertFrom-Json)) {
        $ciReceipt = $receipt
        Write-Host "Using passing Windows quality tests for $($snapshot.commit)."
    }
}
$runTests = !$ciReceipt
if ($UsePassedCI -and $runTests) { Write-Host 'No matching CI evidence for this build. Running local verification.' }
foreach ($id in $components) {
    $id = $id.ToLowerInvariant()
    $mutex = [Threading.Mutex]::new($false, "Local\HomeHub-build-$id")
    $locked = $false
    $stage = $null
    $componentTimer = [Diagnostics.Stopwatch]::StartNew()
    try {
        try { $locked = $mutex.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $locked = $true }
        if (!$locked) { throw "A build for $id is already running." }
        try { Clear-WorkspaceBuildStages "^\.build-$id-[a-f0-9]{32}$" ([DateTime]::UtcNow.AddHours(-24)) -Apply | Out-Host }
        catch { Write-Warning "Could not remove old $id build workspaces. $($_.Exception.Message)" }
        $build = [guid]::NewGuid().ToString('N')
        $stage = Join-Path $artifacts ".build-$id-$build"
        $bundle = Join-Path $stage $id
        New-Item -ItemType Directory -Path $bundle -Force | Out-Null
        $sourceEvidence = Join-Path $stage 'tested-source.json'
        [IO.File]::WriteAllText($sourceEvidence, $buildSource)
        $source = Join-Path $root "apps/$id"
        $version = '1.0.0'
        switch ($id) {
            'platform' {
                $bundledNode = Join-Path $bundle 'node.exe'
                Copy-Item -LiteralPath $NodeBinary -Destination $bundledNode
                if ((FileDigest $bundledNode) -ne $registry.node.sha256) { throw 'The platform Node.js executable changed during the build.' }
                $localTools = Join-Path ([IO.Path]::GetTempPath()) "HomeHub-Node-$nodeVersion"
                & "$PSScriptRoot/Provision-FFprobe.ps1" -Bundle $bundle -WorkDirectory $stage -LocalToolDirectory $localTools
                $verification = if ($runTests) { @{ReportPath="$bundle/test-results.json"} } else { @{BuildOnly=$true} }
                & "$PSScriptRoot/Test.ps1" -Component platform -NodeBinary $bundledNode -GatewayOutputDirectory $bundle @verification
                Copy-Item -Path "$root/platform/*.mjs" -Destination $bundle
                Copy-Item -Path "$root/platform/*.mts" -Exclude 'seal-build.mts','build-evidence.mts' -Destination $bundle
                $cluster = New-Item -ItemType Directory -Path "$bundle/cluster"
                Copy-Item -Path "$root/platform/cluster/*.mts" -Exclude 'lab.mts','definition-preview.mts' -Destination $cluster.FullName
                Copy-Item -LiteralPath "$root/shared/node/atomic-json.mts","$root/shared/node/request-log.mts","$root/config/home.json" -Destination $bundle -Force
                Copy-Item -LiteralPath "$root/shared/node/camera-persistence.mts" -Destination "$bundle/camera-data-contract.mts" -Force
                Copy-Item -LiteralPath "$root/shared/contracts/home-rules.mts" -Destination "$bundle/home-rules-contract.mts" -Force
                Copy-Item -LiteralPath "$root/shared/contracts/rest-days.mts","$root/shared/contracts/home-problems.mts" -Destination $bundle -Force
                # Check the mounted gateway against the flattened runtime layout before building the remaining packages.
                & $bundledNode --input-type=module -e "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[1]));" (Join-Path $bundle 'gateway.mts')
                CheckExit 'Packaged gateway imports'
                & "$root/apps/camera/build/Build-ConfigTool.ps1" -OutputDirectory $bundle
                Copy-Item -LiteralPath "$root/config/apps.json","$root/scripts/Watch.ps1","$root/shared/licenses/node-LICENSE.txt" -Destination $bundle
                Copy-Item -LiteralPath "$root/shared/ui/favicon.svg","$root/shared/ui/homehub.webmanifest","$root/shared/ui/homehub-192.png","$root/shared/ui/homehub-512.png","$root/shared/ui/heebo-hebrew.woff2","$root/shared/ui/heebo-latin.woff2","$root/shared/ui/presentation.js","$root/shared/ui/bounded-json.js","$root/windows/HomeHub.ico" -Destination $bundle
                & "$root/windows/Build.ps1" -OutputDirectory $bundle
                if ($certificate) {
                    foreach ($name in 'HomeHub.exe','HomeHub-Updater.exe','HomeHub-Entry.exe','HomeHub-Job.exe','camera-config.exe') {
                        SignHomeHubExecutable "$bundle/$name" $certificate $TimestampServer
                    }
                }
                Set-Content -LiteralPath (Join-Path $bundle 'node-version.txt') -Value $nodeVersion -Encoding ASCII
            }
            'hub' {
                Copy-Item -LiteralPath "$root/hub/server.mjs","$root/hub/server.mts","$root/hub/shortcut-http.mts","$root/hub/shortcut-upstream.mts","$root/hub/camera-device-relay.mts","$root/hub/rules-http.mts","$root/hub/rule-devices.mts","$root/hub/native-schedules.mts","$root/hub/schedule-results.mts","$root/hub/app-requests.mts","$root/platform/rpc.mts","$root/platform/record.mts" -Destination $bundle
                Copy-Item -LiteralPath "$root/platform/upstream-websocket.mts" -Destination "$bundle/stream-relay.mts"
                Copy-Item -LiteralPath "$root/shared/contracts/home-rules.mts" -Destination "$bundle/home-rules-contract.mts"
                Copy-Item -LiteralPath "$root/shared/contracts/rest-days.mts" -Destination $bundle
                Copy-Item -LiteralPath "$root/apps/camera/public/camera-inventory.js","$root/apps/camera/public/camera-http.js","$root/shared/ui/bounded-json.js" -Destination $bundle
                $frontend = New-Item -ItemType Directory -Path "$bundle/frontend"
                Copy-Item -LiteralPath "$root/shared/ui/talk-capture.js" -Destination $frontend.FullName
                Copy-Item -LiteralPath "$root/hub/frontend/native-shortcut-contract.mts","$root/hub/frontend/dreame-shortcut-contract.mts","$root/hub/frontend/camera-shortcut-contract.mts","$root/hub/frontend/home-schedule-contract.mts" -Destination $frontend.FullName
                Get-ChildItem -LiteralPath "$root/hub/frontend" -File |
                    Where-Object { $_.Extension -in '.html','.css' } |
                    Copy-Item -Destination $frontend.FullName
                Copy-Item -LiteralPath "$root/shared/ui/homehub.webmanifest","$root/shared/ui/homehub-192.png","$root/shared/ui/homehub-512.png" -Destination $frontend.FullName
                & "$PSScriptRoot/Test.ps1" -Component hub -NodeBinary $NodeBinary -HubOutputDirectory $frontend.FullName -BuildOnly:(!$runTests)
                Copy-Item -LiteralPath "$root/shared/node/managed-http.mts","$root/shared/node/request-log.mts" -Destination $bundle
                Copy-Item -LiteralPath "$root/config/apps.json" -Destination $bundle
                Copy-Item -LiteralPath "$root/shared/ui/base.css","$root/shared/ui/camera-archive.css","$root/shared/ui/theme.js","$root/shared/ui/icons.svg","$root/shared/ui/favicon.svg","$root/shared/ui/presentation.css","$root/shared/ui/heebo-hebrew.woff2","$root/shared/ui/heebo-latin.woff2","$root/shared/ui/presentation.js","$root/shared/ui/floating-notice.css" -Destination "$bundle/frontend"
            }
            'camera' {
                if ($runTests) {
                    $cameraReporter = @(Get-HomeHubTestReporter "$bundle/test-results.json")
                    Invoke-HomeHubCameraNodeTests $NodeBinary ($cameraReporter + "$source/tests/*.test.mjs") $stage
                }
                if (!$Go2RtcBinary) {
                    $activeBuild = try {
                        (Get-Content -LiteralPath "$DataRoot/state/camera.json" -Raw -ErrorAction Stop | ConvertFrom-Json).active.buildId
                    } catch { $null }
                    if ($activeBuild -cmatch '^[a-f0-9]{32}$') {
                        $installedEngine = Join-Path $InstallRoot "releases/camera/$activeBuild/$($registry.go2rtc.entry)"
                        $Go2RtcBinary = Find-PinnedFile @($installedEngine) $registry.go2rtc.sha256
                    }
                }
                if (!$Go2RtcBinary) {
                    $Go2RtcBinary = Join-Path $stage $registry.go2rtc.entry
                    & "$source/build/Build-Go2Rtc.ps1" -OutputFile $Go2RtcBinary
                }
                $Go2RtcBinary = (Resolve-Path -LiteralPath $Go2RtcBinary).Path
                if ((FileDigest $Go2RtcBinary) -ne $registry.go2rtc.sha256) {
                    throw 'go2rtc SHA256 does not match config/apps.json.'
                }
                $binaryDir = Join-Path $stage 'camera-tool'
                & "$source/Build-DeviceTool.ps1" -RuntimeDirectory $binaryDir -BuildOnly:(!$runTests)
                New-Item -ItemType Directory -Path "$bundle/build","$bundle/local" | Out-Null
                Copy-Item -Path "$source/*.mjs","$source/*.mts" -Destination $bundle
                Copy-Item -LiteralPath "$root/shared/node/atomic-json.mts","$root/shared/node/camera-persistence.mts" -Destination $bundle -Force
                Copy-Item -LiteralPath "$root/shared/node/managed-http.mts","$root/shared/node/request-log.mts" -Destination $bundle -Force
                Copy-Item -LiteralPath "$source/public" -Destination $bundle -Recurse
                Copy-Item -LiteralPath "$root/shared/ui/bounded-json.js","$root/shared/ui/talk-microphone.js" -Destination "$bundle/public" -Force
                & "$PSScriptRoot/Build-DeviceWeb.ps1" -Component camera -OutputDirectory "$bundle/public"
                Copy-Item -LiteralPath "$root/shared/ui/base.css","$root/shared/ui/camera-archive.css","$root/shared/ui/theme.js","$root/shared/ui/icons.svg","$root/shared/ui/favicon.svg","$root/shared/ui/presentation.css","$root/shared/ui/heebo-hebrew.woff2","$root/shared/ui/heebo-latin.woff2","$root/shared/ui/presentation.js","$root/shared/ui/pointer-reorder.js","$root/shared/ui/home-shortcuts.js","$root/shared/ui/floating-notice.css","$root/shared/ui/talk-capture.js" -Destination "$bundle/public"
                Copy-Item -LiteralPath "$source/build/bridge-source.json" -Destination "$bundle/build"
                Copy-Item -LiteralPath "$binaryDir/camera-device.exe","$binaryDir/camera-device.json" -Destination "$bundle/local"
                Copy-Item -LiteralPath $Go2RtcBinary -Destination "$bundle/$($registry.go2rtc.entry)"
                Copy-Item -LiteralPath "$root/shared/licenses/go2rtc-LICENSE.txt","$root/shared/licenses/XiaomiViewer-LICENSE.txt" -Destination $bundle
            }
            'dreame' {
                & "$source/scripts/build.ps1" -RunTests:$runTests
                $bridge = Join-Path $source 'target/release/DreameBridge.exe'
                $version = & $bridge --version
                CheckExit 'Dreame version'
                Copy-Item -LiteralPath $bridge,"$source/dist","$source/licenses" -Destination $bundle -Recurse
            }
            { $registry.apps.$id.adapter -eq 'python' } {
                $freeze = Join-Path $stage 'freeze'
                $spec = $registry.apps.$id.build
                if ($spec.script -cnotmatch '^(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.ps1$' -or
                    $spec.versionModule -cnotmatch '^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$') {
                    throw "Invalid Python build registration for $id."
                }
                $builder = Join-Path $source $spec.script
                & $builder -BundleDirectory $freeze -RunTests:$runTests
                . "$root/shared/powershell/InstallLocalHome.ps1"
                $python = Get-HomeHubBuildPython $source
                Push-Location $source
                try {
                    $version = & $python -c "from $($spec.versionModule) import VERSION; print(VERSION)"
                    CheckExit 'Python application version'
                } finally { Pop-Location }
                $entry = $registry.apps.$id.entry -replace '\.exe$',''
                Get-ChildItem -LiteralPath "$freeze/$entry" -Force | Copy-Item -Destination $bundle -Recurse
                if ($id -eq 'switcher') {
                    New-Item -ItemType Directory -Path "$bundle/licenses" | Out-Null
                    Get-ChildItem -Path (Join-Path (Split-Path -Parent (Split-Path -Parent $python)) 'Lib/site-packages') -Directory -Filter '*.dist-info' | ForEach-Object {
                        $license = Join-Path $_.FullName 'licenses'
                        if (Test-Path -LiteralPath $license) {
                            Copy-Item -LiteralPath $license -Destination (Join-Path "$bundle/licenses" $_.Name) -Recurse
                        }
                    }
                }
            }
            default { throw "No build adapter is registered for $id." }
        }
        $fontLicenseDestination = $bundle
        if ($id -ne 'platform') {
            $fontLicenseDestination = Join-Path $bundle 'licenses'
            New-Item -ItemType Directory -Path $fontLicenseDestination -Force | Out-Null
        }
        Copy-Item -LiteralPath "$root/shared/licenses/Heebo-OFL.txt" -Destination $fontLicenseDestination
        if ($id -eq 'platform') { GetPlatformPackageFiles (Get-Item -LiteralPath $bundle) $true | Out-Null }
        if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "Invalid build version for $id." }
        $verification = @()
        if ($ciReceipt) {
            [IO.File]::WriteAllText("$bundle/update-ci.json", $ciReceipt)
            $verification = @('--update-ci')
        }
        & $NodeBinary "$root/platform/seal-build.mts" $id $version $build $bundle $sourceEvidence @verification
        CheckExit 'Package manifest'
        if ($certificate) { SignHomeHubDigest "$bundle/release.json" $certificate -ReleaseManifest }
        $releasePath = Join-Path $artifacts "$id-$build"
        $archive = "$releasePath.zip"
        & tar.exe -a -cf "$stage/package.zip" -C $bundle .
        CheckExit 'Package archive'
        $pointer = Join-Path $artifacts "$id.latest"
        $archiveHash = (FileDigest "$stage/package.zip").ToLowerInvariant()
        [IO.File]::WriteAllText("$stage/package.sha256", "$archiveHash  $(Split-Path -Leaf $archive)" + [Environment]::NewLine)
        [IO.File]::WriteAllText("$stage/latest", (Split-Path -Leaf $releasePath))
        $lock = OpenHomeHubArtifacts -Write
        try {
            $sourcePackage = Get-Item -LiteralPath $bundle -Force
            if ($sourcePackage.Parent.Parent.FullName -ne $artifacts -or
                [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($releasePath)) -ne $artifacts -or
                (($sourcePackage.Attributes -bor $sourcePackage.Parent.Attributes) -band [IO.FileAttributes]::ReparsePoint)) {
                throw 'Build publication paths must be inside the artifacts directory.'
            }
            Move-Item -LiteralPath $bundle -Destination $releasePath
            Move-Item -LiteralPath "$stage/package.zip" -Destination $archive
            Move-Item -LiteralPath "$stage/package.sha256" -Destination "$archive.sha256"
            if (Test-Path -LiteralPath $pointer) { [IO.File]::Replace("$stage/latest", $pointer, [NullString]::Value) }
            else { [IO.File]::Move("$stage/latest", $pointer) }
            try { Clear-ComponentArtifacts $id -Apply | Out-Host }
            catch { Write-Warning "Could not prune $id packages. $($_.Exception.Message)" }
        } finally { if ($lock) { $lock.Dispose() } }
        Write-Output "Built $id $version at $archive"
        Write-Host "[$id] Build and verification completed in $($componentTimer.Elapsed.ToString('hh\:mm\:ss'))."
    } catch {
        $_.Exception.Data['HomeHubBuildComponent'] = $id
        throw
    } finally {
        if ($stage -and (Test-Path -LiteralPath $stage -PathType Container)) {
            try { Remove-WorkspaceEntry (Get-Item -LiteralPath $stage -Force) -Apply | Out-Null }
            catch { Write-Warning "Could not remove the $id build workspace. $($_.Exception.Message)" }
        }
        if ($locked) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}
} finally {
    if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() }
}
