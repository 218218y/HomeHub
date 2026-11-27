function Remove-WorkspaceEntry([IO.FileSystemInfo]$Entry, [switch]$Apply) {
    $root = [IO.Path]::GetFullPath($RootDirectory).TrimEnd('\')
    $path = [IO.Path]::GetFullPath($Entry.FullName)
    if (!$path.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) { throw 'Cleanup target is outside the checkout.' }
    foreach ($location in $InstallRoot, $DataRoot, "$env:LOCALAPPDATA/Programs/HomeHub", "$env:LOCALAPPDATA/HomeHub") {
        $protected = [IO.Path]::GetFullPath($location).TrimEnd('\') + '\'
        if ($protected.StartsWith("$path\", [StringComparison]::OrdinalIgnoreCase) -or
            "$path\".StartsWith($protected, [StringComparison]::OrdinalIgnoreCase)) {
            Write-Warning "Skipping installation or data path: $path"
            return
        }
    }
    $entryPath = $path
    while ($true) {
        if ([IO.File]::GetAttributes($entryPath) -band [IO.FileAttributes]::ReparsePoint) {
            Write-Warning "Skipping linked path: $entryPath"
            return
        }
        if ($entryPath -eq $root) { break }
        $entryPath = [IO.Path]::GetDirectoryName($entryPath)
    }
    if (!$Apply) { Write-Output "Would remove $path"; return }
    if ($Entry.PSIsContainer) {
        $pending = New-Object 'System.Collections.Generic.Stack[string]'
        $pending.Push($path)
        while ($pending.Count) {
            foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($pending.Pop())) {
                $attributes = [IO.File]::GetAttributes($child)
                if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
                    Write-Warning "Skipping directory containing a linked path: $path"
                    return
                }
                if ($attributes -band [IO.FileAttributes]::Directory) { $pending.Push($child) }
            }
        }
        Remove-Item -LiteralPath $path -Recurse -Force
    } else { Remove-Item -LiteralPath $path -Force }
    Write-Output "Removed $path"
}

function Get-ProtectedBuilds([string]$Component) {
    if ($Component -eq 'platform') {
        foreach ($folder in @($InstallRoot, "$env:LOCALAPPDATA/Programs/HomeHub") | Select-Object -Unique) {
            $path = Join-Path $folder 'platform.active'
            if (Test-Path -LiteralPath $path -PathType Leaf) {
                $build = [IO.File]::ReadAllText($path).Trim()
                if ($build -cnotmatch '^[a-f0-9]{32}$') { throw 'Invalid installed Platform pointer.' }
                "platform-$build"
            }
        }
    } else {
        foreach ($folder in @($DataRoot, "$env:LOCALAPPDATA/HomeHub") | Select-Object -Unique) {
            $path = Join-Path $folder "state/$Component.json"
            if (Test-Path -LiteralPath $path -PathType Leaf) {
                $state = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
                if (!$state.active) { throw "Invalid installed $Component state." }
                foreach ($snapshot in @($state.active, $state.previous) | Where-Object { $_ }) {
                    if ($snapshot.buildId -cnotmatch '^[a-f0-9]{32}$') { throw "Invalid installed $Component build ID." }
                    "$Component-$($snapshot.buildId)"
                }
            }
        }
    }
}

function Clear-ComponentArtifacts([string]$Component, [switch]$Apply) {
    $folder = Join-Path $RootDirectory 'artifacts'
    if (!(Test-Path -LiteralPath "$folder/$Component.latest" -PathType Leaf)) { return }
    $latest = PackagePath $Component
    $manifest = Get-Content -LiteralPath "$latest/release.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.id -cne $Component -or "$Component-$($manifest.buildId)" -cne (Split-Path -Leaf $latest)) {
        throw "The latest $Component build has an invalid manifest."
    }
    $latestName = Split-Path -Leaf $latest
    $installed = @(Get-ProtectedBuilds $Component)
    $pattern = '^(' + [regex]::Escape($Component) + '-[a-f0-9]{32})(\.zip(\.sha256)?)?$'
    foreach ($entry in Get-ChildItem -LiteralPath $folder -Filter "$Component-*" -Force) {
        if ($entry.Name -cmatch $pattern -and $entry.PSIsContainer -eq !$Matches[2] -and $Matches[1] -ne $latestName -and
            (!$entry.PSIsContainer -or $Matches[1] -notin $installed)) {
            Remove-WorkspaceEntry $entry -Apply:$Apply
        }
    }
}

function Test-DistributionMark($Entry, [string]$Name) {
    $path = Join-Path $Entry.FullName $Name
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { return $false }
    $mark = [IO.File]::ReadAllText($path).Trim()
    $checksum = ([IO.File]::ReadAllText((Join-Path $Entry.FullName 'HomeHub-Setup.exe.sha256')).Trim() -split '\s+')[0]
    return ($mark -cmatch '^[a-f0-9]{64}$' -and $mark -eq $checksum)
}

function Clear-DistributionArtifacts([switch]$Apply) {
    $folder = Join-Path $RootDirectory 'artifacts'
    if (!(Test-Path -LiteralPath $folder -PathType Container)) { return }
    $pattern = '^(HomeHub-Windows-x64-\d{8}-\d{6}-[a-f0-9]{8})(\.zip(\.(?:sha256|p7s))?)?$'
    $entries = @(Get-ChildItem -LiteralPath $folder -Filter 'HomeHub-Windows-x64-*' -Force | Where-Object {
        $_.Name -cmatch $pattern -and $_.PSIsContainer -eq !$Matches[2]
    })
    $complete = @($entries | Where-Object {
        $_.PSIsContainer -and !($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
        (Test-Path -LiteralPath "$($_.FullName)/HomeHub-Setup.exe" -PathType Leaf) -and
        (Test-Path -LiteralPath "$($_.FullName)/HomeHub-Setup.exe.sha256" -PathType Leaf) -and
        (Test-Path -LiteralPath "$($_.FullName).zip" -PathType Leaf) -and
        (Test-Path -LiteralPath "$($_.FullName).zip.sha256" -PathType Leaf)
    } | Sort-Object LastWriteTimeUtc, Name -Descending)
    if (!$complete.Count) { return }
    $protected = @($complete[0].Name)
    $verified = $complete | Where-Object { Test-DistributionMark $_ 'clean-windows.passed' } | Select-Object -First 1
    if ($verified) { $protected += $verified.Name }
    $signed = $complete | Where-Object { Test-DistributionMark $_ 'authenticode.passed' } | Select-Object -First 1
    if ($signed) { $protected += $signed.Name }
    foreach ($entry in $entries) {
        if ($entry.Name -cmatch $pattern -and $Matches[1] -notin $protected) { Remove-WorkspaceEntry $entry -Apply:$Apply }
    }
}

function Clear-WorkspaceBuildStages([string]$Pattern, [datetime]$OlderThan, [switch]$Apply) {
    $folder = Join-Path $RootDirectory 'artifacts'
    if (!(Test-Path -LiteralPath $folder -PathType Container)) { return }
    foreach ($entry in Get-ChildItem -LiteralPath $folder -Directory -Force) {
        if ($entry.Name -cmatch $Pattern -and $entry.LastWriteTimeUtc -lt $OlderThan) { Remove-WorkspaceEntry $entry -Apply:$Apply }
    }
}

function Clear-WorkspaceTestArtifacts([datetime]$OlderThan, [switch]$Apply) {
    $folder = Join-Path $RootDirectory '.test-state'
    if (!(Test-Path -LiteralPath $folder -PathType Container)) { return }
    $pattern = '^(?:(?:lifecycle|migration|setup|lan|maintenance|storage)-[a-zA-Z0-9]{6}|(?:windows-sandbox|go|dreame)-[a-f0-9]{32})$'
    foreach ($entry in Get-ChildItem -LiteralPath $folder -Directory -Force) {
        if ($entry.Name -cmatch $pattern -and $entry.LastWriteTimeUtc -lt $OlderThan) { Remove-WorkspaceEntry $entry -Apply:$Apply }
    }
}
