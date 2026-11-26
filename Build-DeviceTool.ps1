[CmdletBinding()]
param(
    [string] $SourceDirectory = 'C:\XiaomiViewer-stage1-source',
    [string] $RuntimeDirectory,
    [switch] $Rollback
)

$ErrorActionPreference = 'Stop'
if (!$RuntimeDirectory) { $RuntimeDirectory = Join-Path $PSScriptRoot 'local' }
$runtime = [IO.Path]::GetFullPath($RuntimeDirectory)
$installed = Join-Path $runtime 'camera-device.exe'
$previous = Join-Path $runtime 'camera-device.previous.exe'
$metadata = Join-Path $runtime 'camera-device.json'
$previousMetadata = Join-Path $runtime 'camera-device.previous.json'
$build = Join-Path $PSScriptRoot 'build'
$pin = Get-Content -LiteralPath (Join-Path $build 'bridge-source.json') -Raw | ConvertFrom-Json
$bridge = if (!$Rollback) { Join-Path (Resolve-Path -LiteralPath $SourceDirectory).Path 'bridge' }
if (!$Rollback) {
    [string[]]$paths = @(Get-ChildItem -LiteralPath (Join-Path $bridge 'internal') -File -Recurse | ForEach-Object FullName)
    [Array]::Sort($paths, [StringComparer]::Ordinal)
    $lines = foreach ($file in $paths) {
        $file.Substring($bridge.Length + 1).Replace('\', '/') + '=' + (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $sourceHash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($lines -join "`n"))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
    if ($sourceHash -ne $pin.internalSha256) { throw 'The Xiaomi bridge source differs from the verified build. Use the recorded source snapshot.' }
}
$stage = Join-Path $runtime ('build-' + [guid]::NewGuid().ToString('N'))
$commandDirectory = Join-Path $stage 'cmd\camera-hub'
New-Item -ItemType Directory -Path $commandDirectory -Force | Out-Null
Push-Location -LiteralPath $stage
try {
    if ($Rollback) {
        if (!(Test-Path -LiteralPath $previous -PathType Leaf)) { throw 'No previous Camera Device build is available.' }
        $rollbackFile = Join-Path $stage 'camera-device.exe'
        Copy-Item -LiteralPath $previous -Destination $rollbackFile
        if (Test-Path -LiteralPath $installed -PathType Leaf) { [IO.File]::Replace($rollbackFile, $installed, $previous) }
        else { [IO.File]::Move($rollbackFile, $installed) }
        if (Test-Path -LiteralPath $previousMetadata -PathType Leaf) {
            $rollbackMetadata = Join-Path $stage 'camera-device.json'
            Copy-Item -LiteralPath $previousMetadata -Destination $rollbackMetadata
            if (Test-Path -LiteralPath $metadata -PathType Leaf) { [IO.File]::Replace($rollbackMetadata, $metadata, $previousMetadata) }
            else { [IO.File]::Move($rollbackMetadata, $metadata) }
        } elseif (Test-Path -LiteralPath $metadata -PathType Leaf) {
            # Versions installed before the manifest was introduced have none.
            [IO.File]::Move($metadata, $previousMetadata)
        }
        return
    }
    Copy-Item -LiteralPath (Join-Path $build 'go.mod'),(Join-Path $build 'go.sum') -Destination $stage
    Copy-Item -LiteralPath (Join-Path $bridge 'internal') -Destination $stage -Recurse
    Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'device-tool') -Filter '*.go' -File |
        Copy-Item -Destination $commandDirectory
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'device-tool\bridge\archive_position.go') -Destination (Join-Path $stage 'internal\stream')
    $env:CGO_ENABLED = '0'
    & go test -mod=readonly ./cmd/camera-hub
    if ($LASTEXITCODE -ne 0) { throw 'Camera device tool tests failed.' }
    & go build -mod=readonly -trimpath -o 'camera-device.exe' ./cmd/camera-hub
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the camera device tool.' }
    $go2rtcModule = & go list -m -f '{{.Dir}}' github.com/AlexxIT/go2rtc
    if ($LASTEXITCODE -ne 0) { throw 'Could not find the go2rtc license.' }
    $built = Join-Path $stage 'camera-device.exe'
    $manifest = Join-Path $stage 'camera-device.json'
    [ordered]@{
        sha256 = (Get-FileHash -LiteralPath $built -Algorithm SHA256).Hash.ToLowerInvariant()
        bridgeRevision = $pin.revision
        bridgeSourceSha256 = $sourceHash
        go = (& go version) -replace '^go version ', ''
        go2rtcLibrary = $pin.go2rtc
    } | ConvertTo-Json | Set-Content -LiteralPath $manifest -Encoding utf8
    if (Test-Path -LiteralPath $installed -PathType Leaf) {
        [IO.File]::Replace($built, $installed, $previous)
    } else {
        [IO.File]::Move($built, $installed)
    }
    if (Test-Path -LiteralPath $metadata -PathType Leaf) { [IO.File]::Replace($manifest, $metadata, $previousMetadata) }
    else { [IO.File]::Move($manifest, $metadata) }
    Copy-Item -LiteralPath (Join-Path $SourceDirectory 'LICENSE') -Destination (Join-Path $runtime 'XiaomiViewer-LICENSE.txt') -Force
    Copy-Item -LiteralPath (Join-Path $go2rtcModule 'LICENSE') -Destination (Join-Path $runtime 'go2rtc-LICENSE.txt') -Force
} finally {
    Pop-Location
    $item = Get-Item -LiteralPath $stage
    if ($item.Parent.FullName -eq [IO.Path]::GetFullPath($runtime) -and
        $item.Name -match '^build-[a-f0-9]{32}$' -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $item.FullName -Recurse -Force
    }
}
