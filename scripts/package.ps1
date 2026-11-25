$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$artifact = Join-Path $root 'artifacts'
$name = 'DreameWebControl-Windows-x64'
$stage = Join-Path $artifact $name
$engine = Join-Path $root 'target\release\DreameBridge.exe'
if (-not (Test-Path -LiteralPath $engine)) { throw 'Build the release executable first.' }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$dist = Join-Path $stage 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
Copy-Item -LiteralPath $engine -Destination $stage
Copy-Item -Path (Join-Path $root 'dist\*') -Destination $dist -Recurse -Force
Copy-Item -LiteralPath (Join-Path $root 'licenses') -Destination $stage -Recurse -Force
Copy-Item -LiteralPath (Join-Path $root 'docs') -Destination $stage -Recurse -Force
Copy-Item -LiteralPath (Join-Path $root 'README.md') -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $root 'config.example.env') -Destination $stage -Force
foreach ($file in 'install.ps1','start.ps1','measure.ps1','Install.cmd','Uninstall.cmd') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $stage -Force
}
$zip = Join-Path $artifact "$name.zip"
Compress-Archive -LiteralPath $stage -DestinationPath $zip -Force
Get-FileHash -LiteralPath $zip -Algorithm SHA256
