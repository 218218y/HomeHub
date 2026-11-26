[CmdletBinding()]
param([string]$OutputDirectory)
. "$PSScriptRoot/Common.ps1"
if (!$OutputDirectory) { $OutputDirectory = Join-Path $RootDirectory 'artifacts' }
$destination = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Path $destination -Force | Out-Null
$stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
$unique = [guid]::NewGuid().ToString('N').Substring(0,8)
$stage = Join-Path $destination ".distribution-$unique"
$bundle = Join-Path $stage 'HomeHub'
$archive = Join-Path $destination "HomeHub-Windows-x64-$stamp-$unique.zip"
try {
    New-Item -ItemType Directory -Path "$bundle/artifacts","$bundle/scripts" -Force | Out-Null
    foreach ($id in 'platform','hub','camera','dreame','climate','lighting','switcher') {
        $package = PackagePath $id
        $name = Split-Path -Leaf $package
        Copy-Item -LiteralPath $package -Destination "$bundle/artifacts" -Recurse
        Copy-Item -LiteralPath "$RootDirectory/artifacts/$id.latest" -Destination "$bundle/artifacts"
        if ($id -eq 'platform') {
            VerifyPlatform "$bundle/artifacts/$name" | Out-Null
            $verifyNode = "$bundle/artifacts/$name/node.exe"
        } else {
            & $verifyNode --no-warnings "$RootDirectory/platform/verify-package.mjs" "$bundle/artifacts/$name" $id
            if ($LASTEXITCODE) { throw "Package validation failed for $id." }
        }
    }
    Copy-Item -LiteralPath "$RootDirectory/Install.cmd","$RootDirectory/Start.cmd","$RootDirectory/Update.cmd","$RootDirectory/Manage.cmd","$RootDirectory/README.md","$RootDirectory/docs" -Destination $bundle -Recurse
    Copy-Item -LiteralPath "$PSScriptRoot/Install.ps1","$PSScriptRoot/Common.ps1","$PSScriptRoot/Update.ps1","$PSScriptRoot/Manage.ps1" -Destination "$bundle/scripts"
    & tar.exe -a -cf "$stage/distribution.zip" -C $stage HomeHub
    if ($LASTEXITCODE) { throw 'Could not create HomeHub distribution.' }
    Move-Item -LiteralPath "$stage/distribution.zip" -Destination $archive
    $digest = (FileDigest $archive).ToLowerInvariant()
    [IO.File]::WriteAllText("$archive.sha256", "$digest  $(Split-Path -Leaf $archive)" + [Environment]::NewLine)
    Write-Output $archive
} finally {
    if (Test-Path -LiteralPath $stage) {
        $scratch = Get-Item -LiteralPath $stage
        if ($scratch.Parent.FullName -eq $destination -and $scratch.Name -ceq ".distribution-$unique" -and
            !($scratch.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Remove-Item -LiteralPath $scratch.FullName -Recurse -Force
        }
    }
}
