[CmdletBinding()]
param([string] $SourceDirectory = 'C:\XiaomiViewer-stage1-source')

$ErrorActionPreference = 'Stop'
$bridge = Join-Path (Resolve-Path -LiteralPath $SourceDirectory).Path 'bridge'
$runtime = Join-Path $PSScriptRoot 'local'
$stage = Join-Path $runtime ('build-' + [guid]::NewGuid().ToString('N'))
$commandDirectory = Join-Path $stage 'cmd\camera-hub'
New-Item -ItemType Directory -Path $commandDirectory -Force | Out-Null
Push-Location -LiteralPath $stage
try {
    foreach ($item in @('go.mod', 'go.sum', 'internal')) {
        Copy-Item -LiteralPath (Join-Path $bridge $item) -Destination $stage -Recurse
    }
    Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'device-tool') -Filter '*.go' -File |
        Copy-Item -Destination $commandDirectory
    $env:CGO_ENABLED = '0'
    & go get gopkg.in/yaml.v3@v3.0.1 github.com/AlexxIT/go2rtc/pkg/mp4@v1.9.15
    if ($LASTEXITCODE -ne 0) { throw 'Could not load the build dependencies.' }
    & go test ./cmd/camera-hub
    if ($LASTEXITCODE -ne 0) { throw 'Camera device tool tests failed.' }
    & go build -trimpath -o 'camera-device.exe' ./cmd/camera-hub
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the camera device tool.' }
    $go2rtcModule = & go list -m -f '{{.Dir}}' github.com/AlexxIT/go2rtc
    if ($LASTEXITCODE -ne 0) { throw 'Could not find the go2rtc license.' }
    $built = Join-Path $stage 'camera-device.exe'
    $installed = Join-Path $runtime 'camera-device.exe'
    if (Test-Path -LiteralPath $installed -PathType Leaf) {
        [IO.File]::Replace($built, $installed, (Join-Path $stage 'camera-device.previous.exe'))
    } else {
        [IO.File]::Move($built, $installed)
    }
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
