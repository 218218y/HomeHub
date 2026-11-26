param([ValidatePattern('^\d+\.\d+\.\d+$')][string] $Version)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$artifact = Join-Path $root 'artifacts'
$name = 'DreameWebControl-Windows-x64'
$scratch = Join-Path $artifact ('.package-' + [guid]::NewGuid().ToString('N'))
$stage = Join-Path $scratch $name
$engine = Join-Path $root 'target\release\DreameBridge.exe'
if (-not (Test-Path -LiteralPath $engine)) { throw 'Build the release executable first.' }
$dist = Join-Path $root 'dist'
if (-not (Test-Path -LiteralPath (Join-Path $dist 'index.html'))) { throw 'Build the web assets first.' }
$engineVersion = & $engine --version
if ($LASTEXITCODE -ne 0 -or $engineVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'Could not read the bridge version.' }
$webVersion = Get-Content -LiteralPath (Join-Path $dist 'version.json') -Raw | ConvertFrom-Json
if ($webVersion.version -ne $engineVersion -or $webVersion.apiVersion -ne 1 -or ($Version -and $Version -ne $engineVersion)) {
    throw 'The bridge, web assets and package versions must match.'
}
if (!$Version) { $Version = $engineVersion }
New-Item -ItemType Directory -Path $stage -Force | Out-Null
try {
    Copy-Item -LiteralPath $engine -Destination $stage
    foreach ($entry in 'dist','licenses','docs','README.md','config.example.env') {
        Copy-Item -LiteralPath (Join-Path $root $entry) -Destination $stage -Recurse
    }
    foreach ($file in 'install.ps1','start.ps1','StartHidden.vbs','measure.ps1','Install.cmd','Uninstall.cmd') {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $stage
    }
    $zip = Join-Path $artifact $(if ($Version) { "$name-$Version.zip" } else { "$name.zip" })
    $draft = Join-Path $scratch "$name.zip"
    Compress-Archive -LiteralPath $stage -DestinationPath $draft
    Move-Item -LiteralPath $draft -Destination $zip -Force
    Get-FileHash -LiteralPath $zip -Algorithm SHA256
} finally {
    $folder = Get-Item -LiteralPath $scratch -Force
    if ($folder.FullName -eq [IO.Path]::GetFullPath($scratch) -and
        $folder.Parent.FullName -eq [IO.Path]::GetFullPath($artifact) -and
        -not ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $folder.FullName -Recurse -Force
    }
}
