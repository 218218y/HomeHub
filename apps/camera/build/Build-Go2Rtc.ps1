[CmdletBinding()]
param([Parameter(Mandatory)][string] $OutputFile)

$ErrorActionPreference = 'Stop'
$destination = [IO.Path]::GetFullPath($OutputFile)
$moduleDirectory = Join-Path $PSScriptRoot 'go2rtc'
$registryPath = Join-Path $PSScriptRoot '../../../config/apps.json'
$engine = (Get-Content -LiteralPath $registryPath -Raw | ConvertFrom-Json).go2rtc
$module = 'github.com/AlexxIT/go2rtc'
$goMod = Get-Content -LiteralPath (Join-Path $moduleDirectory 'go.mod') -Raw
$toolchain = [regex]::Match($goMod, '(?m)^go (1\.\d+\.\d+)\r?$')
if (!$toolchain.Success -or $engine.sha256 -cnotmatch '^[a-f0-9]{64}$') {
    throw 'Invalid go2rtc toolchain or executable pin.'
}
$buildEnvironment = @{
    GOTOOLCHAIN = 'go' + $toolchain.Groups[1].Value
    GOENV = 'off'
    GOWORK = 'off'
    GOFLAGS = ''
    GOEXPERIMENT = ''
    GOOS = 'windows'
    GOARCH = 'amd64'
    GOAMD64 = 'v1'
    CGO_ENABLED = '0'
}
$originalEnvironment = @{}
$temporary = Join-Path (Split-Path -Parent $destination) ('.go2rtc-' + [guid]::NewGuid().ToString('N') + '.exe')
Push-Location -LiteralPath $moduleDirectory
try {
    foreach ($key in $buildEnvironment.Keys) {
        $originalEnvironment[$key] = [Environment]::GetEnvironmentVariable($key)
        [Environment]::SetEnvironmentVariable($key, $buildEnvironment[$key])
    }
    $version = & go list -mod=readonly -m -f '{{.Version}}' $module
    if ($LASTEXITCODE -ne 0 -or $version -cne ('v' + $engine.version)) {
        throw 'The go2rtc source module does not match config/apps.json.'
    }
    & go build -mod=readonly -trimpath -buildvcs=false -ldflags '-s -w -buildid=' -o $temporary $module
    if ($LASTEXITCODE -ne 0) { throw 'Could not build go2rtc.' }
    $digest = (Get-FileHash -LiteralPath $temporary -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($digest -cne $engine.sha256) {
        throw "go2rtc SHA-256 $digest does not match config/apps.json."
    }
    if ([IO.File]::Exists($destination)) {
        [IO.File]::Replace($temporary, $destination, [NullString]::Value)
    } else {
        [IO.File]::Move($temporary, $destination)
    }
} finally {
    foreach ($key in $originalEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($key, $originalEnvironment[$key])
    }
    Pop-Location
    [IO.File]::Delete($temporary)
}
