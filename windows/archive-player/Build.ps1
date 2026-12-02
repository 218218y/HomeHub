[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$SourceArchive,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [switch]$CompileOnly
)

$ErrorActionPreference = 'Stop'
$archive = (Resolve-Path -LiteralPath $SourceArchive).Path
$expected = 'E7CAB503D1D7D5849B89D2CF0E1EE60D0EF6D012407791B644B9CFC0CC225FDF'
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) {
    throw 'Use the official VideoLAN vlc-3.0.24.tar.xz source archive.'
}

if (!$CompileOnly) {
    $programFiles = [Environment]::GetFolderPath('ProgramFiles')
    $runtime = Join-Path $programFiles 'VideoLAN/VLC'
    foreach ($name in 'vlc.exe', 'libvlc.dll', 'libvlccore.dll') {
        $file = Get-Item -LiteralPath (Join-Path $runtime $name)
        $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne 'VideoLAN') {
            throw "The installed VideoLAN $name failed signature verification."
        }
        Write-Output "$name SHA-256 $((Get-FileHash -LiteralPath $file.FullName).Hash)"
    }
    if (!(Test-Path -LiteralPath (Join-Path $runtime 'plugins') -PathType Container)) {
        throw 'The installed VideoLAN plugin tree is missing.'
    }
}

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
$install = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if ($LASTEXITCODE -or !$install) { throw 'The Visual Studio x64 C++ build tools are required.' }
$vcvars = Join-Path $install 'VC/Auxiliary/Build/vcvars64.bat'
$settings = & cmd.exe /d /c ('call "' + $vcvars + '" >nul && set')
if ($LASTEXITCODE) { throw 'Could not load the Visual Studio x64 compiler environment.' }

$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$null = New-Item -ItemType Directory -Path $output -Force
$sdk = Join-Path $output ('vlc-sdk-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $sdk
& "$env:SystemRoot/System32/tar.exe" -xf $archive -C $sdk 'vlc-3.0.24/include/vlc'
if ($LASTEXITCODE) { throw 'Could not extract the pinned LibVLC headers.' }
$include = Join-Path $sdk 'vlc-3.0.24/include'
$compilerEnvironment = @{}
foreach ($setting in $settings) {
    if ($setting -match '^(PATH|INCLUDE|LIB|LIBPATH)=(.*)$') {
        $compilerEnvironment[$Matches[1]] = $Matches[2]
    }
}
$saved = @{}
try {
    foreach ($name in $compilerEnvironment.Keys) {
        $saved[$name] = [Environment]::GetEnvironmentVariable($name)
        [Environment]::SetEnvironmentVariable($name, $compilerEnvironment[$name])
    }
    $binary = Join-Path $output 'ArchivePlayerHost.exe'
    $object = Join-Path $output 'ArchivePlayerHost.obj'
    $arguments = @('/nologo', '/std:c++20', '/permissive-', '/EHsc', '/W4', '/WX', '/O2', '/guard:cf', '/utf-8',
        '/DUNICODE', '/D_UNICODE', "/external:I$include", '/external:W0', "/Fe:$binary", "/Fo:$object",
        (Join-Path $PSScriptRoot 'ArchivePlayerHost.cpp'), '/link', '/guard:cf', 'user32.lib', 'gdi32.lib',
        'shell32.lib', 'ole32.lib', 'uuid.lib', 'psapi.lib', 'wintrust.lib', 'crypt32.lib')
    & cl.exe @arguments
    if ($LASTEXITCODE) { throw 'Could not build the LibVLC archive player.' }
    $manifest = [ordered]@{ version=1; libVlc="3.0.24"; sha256=(Get-FileHash -LiteralPath $binary).Hash.ToLowerInvariant() }
    [IO.File]::WriteAllText((Join-Path $output "archive-player.json"), ($manifest | ConvertTo-Json -Compress))
    Write-Output $binary
} finally {
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
}
