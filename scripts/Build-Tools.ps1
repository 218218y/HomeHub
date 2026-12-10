function Find-PinnedFile([string[]]$Candidates, [string]$Sha256) {
    foreach ($candidate in $Candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            $path = (Resolve-Path -LiteralPath $candidate).ProviderPath
            if ((FileDigest $path) -eq $Sha256) { return $path }
        }
    }
}

# A pinned download is reusable only after a complete SHA-256 match. Keep the
# private partial file separate from the published cache entry, even on retry.
function Get-BuildToolCache {
    $artifacts = Join-Path $RootDirectory 'artifacts'
    $cache = Join-Path $artifacts 'build-tools'
    foreach ($folder in $artifacts, $cache) {
        $item = Get-Item -LiteralPath $folder -Force -ErrorAction SilentlyContinue
        if ($item -and (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
            throw "Build tools must be cached inside the checkout: $folder"
        }
        if (!$item) { $null = New-Item -ItemType Directory -Path $folder -Force }
    }
    return $cache
}

function Assert-BuildToolCacheFile([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
        throw "Build tool cache entries must be regular files: $Path"
    }
}

function Resolve-PinnedDownload([string]$Name, [string[]]$Urls, [string]$Sha256, [string]$OverrideVariable) {
    if ($Name -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$' -or $Sha256 -cnotmatch '^[a-fA-F0-9]{64}$' -or
        !$Urls.Count -or @($Urls -notmatch '^https://[^/\s]').Count) {
        throw 'Invalid pinned build tool download specification.'
    }
    $cache = Get-BuildToolCache
    $destination = Join-Path $cache $Name
    Assert-BuildToolCacheFile $destination
    if (Find-PinnedFile @($destination) $Sha256) {
        Write-Host "[tools] Reusing verified $Name."
        return $destination
    }

    $failures = [Collections.Generic.List[string]]::new()
    foreach ($url in $Urls) {
        $result = Receive-PinnedDownload $name $url $sha256 $destination
        if ($result -eq 0) { return $destination }
        $failures.Add("$url (curl exit $result)")
    }
    throw "Could not download pinned $Name from $($failures -join ', '). Set $OverrideVariable to a verified local copy."
}

function Receive-PinnedDownload([string]$Name, [string]$Url, [string]$Sha256, [string]$Destination) {
    # Each source owns its partial bytes. A mirror always begins at byte zero.
    $download = Join-Path (Split-Path -Parent $Destination) ('.tool-' + [guid]::NewGuid().ToString('N') + '.download')
    # In PowerShell 7, handle the native exit code here even if the caller
    # enabled conversion of native failures into terminating errors.
    $PSNativeCommandUseErrorActionPreference = $false
    try {
        $resume = $false
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            $curlArguments = @('--disable', '--fail', '--location', '--silent', '--show-error',
                '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '20',
                '--max-time', '900', '--speed-limit', '1024', '--speed-time', '60')
            if ($resume) { $curlArguments += @('--continue-at', '-') }
            Write-Host "[tools] Downloading $Name (attempt $attempt of 3, resume=$resume)..."
            & curl.exe @curlArguments --output $download $Url | Out-Host
            $exitCode = $LASTEXITCODE
            if ($exitCode -eq 0) {
                if (!(Find-PinnedFile @($download) $Sha256)) {
                    # A resumed transfer can fail integrity if a server/proxy
                    # served different bytes. Retry once from byte zero instead.
                    if ($resume -and $attempt -lt 3) {
                        Write-Warning "Resumed $Name does not match the pinned SHA-256; restarting from byte zero."
                        [IO.File]::Delete($download)
                        $resume = $false
                        continue
                    }
                    throw "Downloaded $Name does not match the pinned SHA-256 ($Sha256)."
                }
                $lock = OpenHomeHubArtifacts -Write
                try {
                    Assert-BuildToolCacheFile $destination
                    if (!(Find-PinnedFile @($destination) $Sha256)) {
                        if ([IO.File]::Exists($destination)) { [IO.File]::Replace($download, $destination, [NullString]::Value) }
                        else { [IO.File]::Move($download, $destination) }
                    }
                } finally { if ($lock) { $lock.Dispose() } }
                return 0
            }
            if ($attempt -eq 3) {
                return $exitCode
            }
            # Resume only after interruption of a transfer. A rejected Range
            # request (including HTTP 416), or any other failure, starts clean.
            $resume = $exitCode -in 18,28,55,56 -and [IO.File]::Exists($download) -and (Get-Item -LiteralPath $download).Length -gt 0
            if (!$resume) { [IO.File]::Delete($download) }
            Write-Warning "Download of $Name interrupted (curl exit $exitCode); retrying."
            Start-Sleep -Seconds 2
        }
    } finally { [IO.File]::Delete($download) }
}

function Resolve-PinnedBuildNode($Spec, [string]$NodeBinary, [string]$InstalledNode) {
    $version = $Spec.version
    $sha256 = $Spec.sha256
    if ($version -cnotmatch '^24\.\d+\.\d+$' -or $sha256 -cnotmatch '^[a-fA-F0-9]{64}$') {
        throw 'Invalid Node.js version or SHA-256 in config/apps.json.'
    }
    if ($NodeBinary) {
        $verified = Find-PinnedFile @($NodeBinary) $sha256
        if (!$verified) { throw "-NodeBinary must point to the official Windows x64 Node.js $version executable (SHA-256 $sha256): $NodeBinary" }
        return $verified
    }

    $cache = Get-BuildToolCache
    $cachedNode = Join-Path $cache "node-$version.exe"
    Assert-BuildToolCacheFile $cachedNode
    $tempNode = Join-Path ([IO.Path]::GetTempPath()) "HomeHub-Node-$version/node.exe"
    $pathNodes = @(Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue | ForEach-Object Source)
    $verified = Find-PinnedFile (@($env:HOMEHUB_NODE_BINARY, $cachedNode, $InstalledNode, $tempNode) + $pathNodes) $sha256
    if ($verified) { return $verified }

    return (Resolve-PinnedDownload "node-$version.exe" "https://nodejs.org/dist/v$version/win-x64/node.exe" $sha256 'HOMEHUB_NODE_BINARY')
}
