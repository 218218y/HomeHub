param([Parameter(Mandatory)][string]$Bundle, [Parameter(Mandatory)][string]$WorkDirectory, [string]$LocalToolDirectory)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/Common.ps1"
$name = 'ffmpeg-9.0.2-essentials_build'
$expected = '4705843ccaaf54257c16ad90f3e952ece33c17df964ecf7bfdbb0f49c7171077'
$archive = $env:HOMEHUB_FFPROBE_ARCHIVE
if (!$archive -and $LocalToolDirectory) {
    $localArchive = Join-Path $LocalToolDirectory 'ffmpeg-9.0.2-verified.7z'
    if ((Test-Path -LiteralPath $localArchive -PathType Leaf) -and
        (FileDigest $localArchive) -eq $expected) { $archive = $localArchive }
}
if (!$archive) {
    $archive = Join-Path $WorkDirectory "$name.7z"
    $url = "https://www.gyan.dev/ffmpeg/builds/packages/$name.7z"
    & curl.exe --fail --location --silent --show-error --connect-timeout 20 --max-time 180 --retry 3 --retry-max-time 180 --output $archive $url
    if ($LASTEXITCODE) { throw 'Could not download the pinned FFmpeg archive. Set HOMEHUB_FFPROBE_ARCHIVE to a verified local copy.' }
}
if ((FileDigest (Resolve-Path -LiteralPath $archive).ProviderPath) -ne $expected) { throw 'FFmpeg archive SHA256 verification failed.' }
& tar.exe -xf $archive -C $WorkDirectory "$name/bin/ffprobe.exe" "$name/LICENSE" "$name/README.txt"
if ($LASTEXITCODE) { throw 'Could not extract the pinned ffprobe executable and notices.' }
Copy-Item -LiteralPath "$WorkDirectory/$name/bin/ffprobe.exe" -Destination $Bundle
Copy-Item -LiteralPath "$WorkDirectory/$name/LICENSE" -Destination "$Bundle/ffprobe-LICENSE.txt"
Copy-Item -LiteralPath "$WorkDirectory/$name/README.txt" -Destination "$Bundle/ffprobe-README.txt"
@"
FFmpeg ffprobe 9.0.2 essentials build by Gyan Doshi, used as a separate executable.
Binary archive: https://www.gyan.dev/ffmpeg/builds/packages/$name.7z
SHA256: $expected
FFmpeg source revision: https://github.com/FFmpeg/FFmpeg/tree/946fcce07b
Build configuration: run ffprobe.exe -buildconf. See the included upstream license and README.
"@ | Set-Content -LiteralPath "$Bundle/ffprobe-SOURCE.txt" -Encoding UTF8
& "$Bundle/ffprobe.exe" -version | Select-Object -First 1
if ($LASTEXITCODE) { throw 'The bundled ffprobe executable did not run.' }
