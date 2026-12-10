[CmdletBinding(DefaultParameterSetName = 'Probe')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Probe')][string]$Bundle,
    [Parameter(Mandatory, ParameterSetName = 'Decoder')][switch]$DecoderOnly,
    [Parameter(Mandatory)][string]$WorkDirectory,
    [string]$LocalToolDirectory
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/Common.ps1"
. "$PSScriptRoot/Build-Tools.ps1"
$name = 'ffmpeg-9.0.2-essentials_build'
$expected = '4705843ccaaf54257c16ad90f3e952ece33c17df964ecf7bfdbb0f49c7171077'
$sources = @(
    "https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/$name.7z"
    "https://www.gyan.dev/ffmpeg/builds/packages/$name.7z"
)
$archive = $env:HOMEHUB_FFPROBE_ARCHIVE
if ($archive) {
    $archive = Find-PinnedFile @($archive) $expected
    if (!$archive) { throw 'HOMEHUB_FFPROBE_ARCHIVE must point to the pinned FFmpeg archive (SHA256 verification failed).' }
}
if (!$archive -and $LocalToolDirectory) {
    $localArchive = Join-Path $LocalToolDirectory 'ffmpeg-9.0.2-verified.7z'
    if ((Test-Path -LiteralPath $localArchive -PathType Leaf) -and
        (FileDigest $localArchive) -eq $expected) { $archive = $localArchive }
}
if (!$archive) {
    $archive = Resolve-PinnedDownload "$name.7z" $sources $expected 'HOMEHUB_FFPROBE_ARCHIVE'
}
if ((FileDigest (Resolve-Path -LiteralPath $archive).ProviderPath) -ne $expected) { throw 'FFmpeg archive SHA256 verification failed.' }
# The camera regression uses the decoder from exactly the same verified
# archive. Extract it only into the private test workspace, not the package.
if ($DecoderOnly) {
    & tar.exe -xf $archive -C $WorkDirectory "$name/bin/ffmpeg.exe"
    if ($LASTEXITCODE) { throw 'Could not extract the pinned FFmpeg test decoder.' }
    $decoder = Join-Path $WorkDirectory "$name/bin/ffmpeg.exe"
    if (!(Test-Path -LiteralPath $decoder -PathType Leaf)) { throw 'The pinned FFmpeg test decoder is missing.' }
    $versionOutput = @(& $decoder -version)
    if ($LASTEXITCODE -ne 0 -or !$versionOutput.Count -or $versionOutput[0] -cnotmatch '^ffmpeg version 9\.0\.2(?:[-+ ]|$)') {
        throw 'The pinned FFmpeg test decoder failed its version check.'
    }
    return $decoder
}
& tar.exe -xf $archive -C $WorkDirectory "$name/bin/ffprobe.exe" "$name/LICENSE" "$name/README.txt"
if ($LASTEXITCODE) { throw 'Could not extract the pinned ffprobe executable and notices.' }
Copy-Item -LiteralPath "$WorkDirectory/$name/bin/ffprobe.exe" -Destination $Bundle
Copy-Item -LiteralPath "$WorkDirectory/$name/LICENSE" -Destination "$Bundle/ffprobe-LICENSE.txt"
Copy-Item -LiteralPath "$WorkDirectory/$name/README.txt" -Destination "$Bundle/ffprobe-README.txt"
@"
FFmpeg ffprobe 9.0.2 essentials build by Gyan Doshi, used as a separate executable.
Binary archive: $($sources[1])
Official mirror: $($sources[0])
SHA256: $expected
FFmpeg source revision: https://github.com/FFmpeg/FFmpeg/tree/946fcce07b
Build configuration: run ffprobe.exe -buildconf. See the included upstream license and README.
"@ | Set-Content -LiteralPath "$Bundle/ffprobe-SOURCE.txt" -Encoding UTF8
& "$PSScriptRoot/Assert-FFprobe.ps1" -Executable "$Bundle/ffprobe.exe"
