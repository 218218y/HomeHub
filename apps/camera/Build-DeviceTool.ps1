[CmdletBinding()]
param(
    [string] $SourceDirectory,
    [string] $RuntimeDirectory,
    [string] $CoveragePath,
    [switch] $Rollback,
    [switch] $TestOnly,
    [switch] $Race,
    [switch] $BuildOnly
)

$ErrorActionPreference = 'Stop'
if ($Race -and (!$TestOnly -or $Rollback)) { throw 'Use -Race with -TestOnly.' }
if ($CoveragePath -and !$TestOnly) { throw 'Use -CoveragePath with -TestOnly.' }
if ($BuildOnly -and ($TestOnly -or $Rollback)) { throw 'BuildOnly requires a Camera Device build.' }
if (!$RuntimeDirectory) { $RuntimeDirectory = Join-Path $PSScriptRoot 'local' }
$runtime = [IO.Path]::GetFullPath($RuntimeDirectory)
$installed = Join-Path $runtime 'camera-device.exe'
$previous = Join-Path $runtime 'camera-device.previous.exe'
$metadata = Join-Path $runtime 'camera-device.json'
$previousMetadata = Join-Path $runtime 'camera-device.previous.json'
$build = Join-Path $PSScriptRoot 'build'
. "$build/Get-GoModuleDirectory.ps1"
$pin = Get-Content -LiteralPath (Join-Path $build 'bridge-source.json') -Raw | ConvertFrom-Json
$stage = Join-Path $runtime ('build-' + [guid]::NewGuid().ToString('N'))
$commandDirectory = Join-Path $stage 'cmd\camera-hub'
New-Item -ItemType Directory -Path $runtime -Force | Out-Null
$lock = [IO.File]::Open((Join-Path $runtime 'camera-device.build.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$preserveStage = $false

function Get-BuildDigest([string]$Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::OpenRead($Path)
        try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
        finally { $stream.Dispose() }
    } finally { $sha.Dispose() }
}

function Assert-BuildPair([string]$Binary, [string]$Manifest) {
    if (!(Test-Path -LiteralPath $Binary -PathType Leaf)) { throw 'Camera Device executable is missing.' }
    if (!$Manifest -or !(Test-Path -LiteralPath $Manifest -PathType Leaf)) { return }
    $record = Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json
    if ($record.sha256 -ne (Get-BuildDigest $Binary)) {
        throw 'Camera Device executable does not match its manifest.'
    }
}

function Set-BuildFile([string]$Destination, [string]$Source) {
    if (!$Source) {
        if (Test-Path -LiteralPath $Destination -PathType Leaf) { Remove-Item -LiteralPath $Destination }
        return
    }
    $candidate = Join-Path $stage ('install-' + [guid]::NewGuid().ToString('N'))
    Copy-Item -LiteralPath $Source -Destination $candidate
    (Get-Item -LiteralPath $candidate).IsReadOnly = $false
    $file = Get-Item -LiteralPath $Destination -ErrorAction SilentlyContinue
    $readOnlyLicense = $file -and $file.IsReadOnly -and $file.Extension -eq '.txt'
    if ($readOnlyLicense) { $file.IsReadOnly = $false }
    try {
        if ($file) { [IO.File]::Replace($candidate, $Destination, "$candidate.replaced") }
        else { [IO.File]::Move($candidate, $Destination) }
    } catch {
        if ($readOnlyLicense -and (Test-Path -LiteralPath $Destination)) {
            (Get-Item -LiteralPath $Destination).IsReadOnly = $true
        }
        throw "Could not replace $Destination. $($_.Exception.Message)"
    }
}

function Install-Build([string]$Binary, [string]$Manifest, [hashtable]$Licenses) {
    Assert-BuildPair $Binary $Manifest
    $saved = @{}
    $destinations = @($installed, $metadata, $previous, $previousMetadata) + @($Licenses.Keys)
    $touched = New-Object 'System.Collections.Generic.List[string]'
    foreach ($file in $destinations) {
        if (Test-Path -LiteralPath $file -PathType Leaf) {
            $copy = Join-Path $stage ('saved-' + [IO.Path]::GetFileName($file))
            Copy-Item -LiteralPath $file -Destination $copy
            $saved[$file] = $copy
        }
    }
    $changes = [ordered]@{}
    $changes[$installed] = if ($saved.ContainsKey($Binary)) { $saved[$Binary] } else { $Binary }
    $changes[$metadata] = if ($Manifest -and $saved.ContainsKey($Manifest)) { $saved[$Manifest] } else { $Manifest }
    if ($saved[$installed]) {
        $changes[$previous] = $saved[$installed]
        $changes[$previousMetadata] = $saved[$metadata]
    }
    foreach ($file in $Licenses.Keys) {
        if (!$saved[$file] -or (Get-BuildDigest $saved[$file]) -ne (Get-BuildDigest $Licenses[$file])) {
            $changes[$file] = $Licenses[$file]
        }
    }
    try {
        foreach ($file in $changes.Keys) {
            Set-BuildFile $file $changes[$file]
            $touched.Add($file)
        }
        Assert-BuildPair $installed $metadata
        if ($saved[$installed]) { Assert-BuildPair $previous $previousMetadata }
    } catch {
        $failure = $_
        for ($i = $touched.Count - 1; $i -ge 0; $i--) {
            $file = $touched[$i]
            try { Set-BuildFile $file $saved[$file] }
            catch { $script:preserveStage = $true }
        }
        if ($script:preserveStage) { throw "Install failed and Windows blocked restoration. Backups are in $stage. $failure" }
        throw $failure
    }
}

try {
    New-Item -ItemType Directory -Path $commandDirectory -Force | Out-Null
    if ($Rollback) {
        if (!(Test-Path -LiteralPath $previousMetadata -PathType Leaf)) { throw 'No verified previous Camera Device build is available.' }
        $rollbackManifest = Get-Content -LiteralPath $previousMetadata -Raw | ConvertFrom-Json
        if ($rollbackManifest.bridgeRevision -ne $pin.revision -or $rollbackManifest.bridgeSourceSha256 -ne $pin.internalSha256 -or
            $rollbackManifest.go2rtcLibrary -ne $pin.go2rtc -or $rollbackManifest.bridgeBackportRevision -ne $pin.backportRevision) {
            throw 'The previous Camera Device build reads a different source pin. Roll back the matching Camera package instead.'
        }
        Install-Build $previous $previousMetadata @{}
        return
    }
    if (!$SourceDirectory) {
        $archive = Join-Path $build 'xiaomi-bridge-source.zip'
        if ((Get-BuildDigest $archive) -ne $pin.archiveSha256) {
            throw 'The bundled Xiaomi source archive differs from the verified snapshot.'
        }
        $SourceDirectory = Join-Path $stage 'source'
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $SourceDirectory)
    }
    $bridge = Join-Path (Resolve-Path -LiteralPath $SourceDirectory).Path 'bridge'
    [string[]]$paths = @(Get-ChildItem -LiteralPath (Join-Path $bridge 'internal') -File -Recurse | ForEach-Object FullName)
    [Array]::Sort($paths, [StringComparer]::Ordinal)
    $lines = foreach ($file in $paths) {
        $file.Substring($bridge.Length + 1).Replace('\', '/') + '=' + (Get-BuildDigest $file)
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $sourceHash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($lines -join "`n"))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
    if ($sourceHash -ne $pin.internalSha256) { throw 'The Xiaomi bridge source differs from the verified build. Use the recorded source snapshot.' }
    Copy-Item -LiteralPath (Join-Path $build 'go.mod'),(Join-Path $build 'go.sum') -Destination $stage
    Copy-Item -LiteralPath (Join-Path $bridge 'internal') -Destination $stage -Recurse
    Copy-Item -LiteralPath (Join-Path $build 'internal/configprofile') -Destination (Join-Path $stage 'internal') -Recurse
    Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'device-tool') -Filter '*.go' -File |
        Copy-Item -Destination $commandDirectory
    Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'device-tool\bridge') -Filter '*.go' -File |
        Copy-Item -Destination (Join-Path $stage 'internal\stream')
    Push-Location -LiteralPath $stage
    $previousCgo = $env:CGO_ENABLED
    try {
        $env:CGO_ENABLED = if ($Race) { '1' } else { '0' }
        $moduleVersion = & go list -mod=readonly -m -f '{{.Version}}' github.com/AlexxIT/go2rtc
        if ($LASTEXITCODE -ne 0 -or $moduleVersion -cne ('v' + $pin.go2rtc)) { throw 'Camera Device go2rtc library does not match the source pin.' }
        if (!$BuildOnly) {
            $testFlags = @(if ($Race) { '-race' }; if ($CoveragePath) { "-coverprofile=$([IO.Path]::GetFullPath($CoveragePath))" })
            & go test @testFlags -mod=readonly -trimpath -buildvcs=false -count=1 ./cmd/... ./internal/...
            if ($LASTEXITCODE -ne 0) { throw 'Camera device tool tests failed.' }
        }
        if ($TestOnly) { return }
        & go build -mod=readonly -trimpath -buildvcs=false -o 'camera-device.exe' ./cmd/camera-hub
        if ($LASTEXITCODE -ne 0) { throw 'Could not build the camera device tool.' }
        $go2rtcModule = Get-GoModuleDirectory -WorkingDirectory $stage -Module 'github.com/AlexxIT/go2rtc'
        $goVersion = (& go version) -replace '^go version ', ''
    } finally {
        $env:CGO_ENABLED = $previousCgo
        Pop-Location
    }
    $built = Join-Path $stage 'camera-device.exe'
    $manifest = Join-Path $stage 'camera-device.json'
    $record = [ordered]@{
        sha256 = Get-BuildDigest $built
        bridgeRevision = $pin.revision
        bridgeSourceSha256 = $sourceHash
        go = $goVersion
        go2rtcLibrary = $moduleVersion.Substring(1)
    }
    if ($pin.backportRevision) { $record.bridgeBackportRevision = $pin.backportRevision }
    $record | ConvertTo-Json | Set-Content -LiteralPath $manifest -Encoding utf8
    $licenses = @{}
    $licenses[(Join-Path $runtime 'XiaomiViewer-LICENSE.txt')] = Join-Path $SourceDirectory 'LICENSE'
    $licenses[(Join-Path $runtime 'go2rtc-LICENSE.txt')] = Join-Path $go2rtcModule 'LICENSE'
    Install-Build $built $manifest $licenses
} finally {
    $lock.Dispose()
    $item = Get-Item -LiteralPath $stage -ErrorAction SilentlyContinue
    if (!$preserveStage -and $item -and $item.Parent.FullName -eq [IO.Path]::GetFullPath($runtime) -and
        $item.Name -match '^build-[a-f0-9]{32}$' -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $item.FullName -Recurse -Force
    }
}
