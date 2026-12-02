function Find-PinnedFile([string[]]$Candidates, [string]$Sha256) {
    foreach ($candidate in $Candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            $path = (Resolve-Path -LiteralPath $candidate).ProviderPath
            if ((FileDigest $path) -eq $Sha256) { return $path }
        }
    }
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

    $artifacts = Join-Path $RootDirectory 'artifacts'
    $cache = Join-Path $artifacts 'build-tools'
    foreach ($folder in $artifacts, $cache) {
        $item = Get-Item -LiteralPath $folder -Force -ErrorAction SilentlyContinue
        if ($item -and (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
            throw "Build tools must be cached inside the checkout: $folder"
        }
    }
    $cachedNode = Join-Path $cache "node-$version.exe"
    $tempNode = Join-Path ([IO.Path]::GetTempPath()) "HomeHub-Node-$version/node.exe"
    $pathNodes = @(Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue | ForEach-Object Source)
    $verified = Find-PinnedFile (@($env:HOMEHUB_NODE_BINARY, $cachedNode, $InstalledNode, $tempNode) + $pathNodes) $sha256
    if ($verified) { return $verified }

    $null = New-Item -ItemType Directory -Path $cache -Force
    $download = Join-Path $cache ('.node-' + [guid]::NewGuid().ToString('N') + '.download')
    $url = "https://nodejs.org/dist/v$version/win-x64/node.exe"
    Write-Host "Downloading pinned Node.js $version for Windows x64..."
    try {
        & curl.exe --fail --location --silent --show-error --max-time 120 --output $download $url
        if ($LASTEXITCODE) { throw "Could not download Node.js $version from $url (curl exit $LASTEXITCODE). Set HOMEHUB_NODE_BINARY to a verified local copy." }
        if ((FileDigest $download) -ne $sha256) { throw "Downloaded Node.js $version does not match the pinned SHA-256 ($sha256)." }
        $lock = OpenHomeHubArtifacts -Write
        try {
            if (!(Find-PinnedFile @($cachedNode) $sha256)) {
                if ([IO.File]::Exists($cachedNode)) { [IO.File]::Replace($download, $cachedNode, [NullString]::Value) }
                else { [IO.File]::Move($download, $cachedNode) }
            }
        } finally { if ($lock) { $lock.Dispose() } }
        return $cachedNode
    } finally { [IO.File]::Delete($download) }
}
