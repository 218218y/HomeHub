[CmdletBinding()]
param([string]$NodeBinary, [string]$Go2RtcBinary, [string]$QualityReport, [switch]$Plan)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/Common.ps1"

function Find-PinnedFile([string[]]$Candidates, [string]$Sha256) {
    foreach ($candidate in $Candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf) -and
            (FileDigest $candidate) -eq $Sha256) { return (Resolve-Path -LiteralPath $candidate).Path }
    }
}

function Get-SourceReport([string]$Commit, [string]$Destination) {
    $api = 'https://api.github.com/repos/218218y/HomeHub/actions'
    $headers = @{ Accept='application/vnd.github+json'; 'User-Agent'='HomeHub-Build' }
    $runs = Invoke-RestMethod -Uri "$api/workflows/windows-quality.yml/runs?branch=main&event=push&head_sha=$Commit" -Headers $headers -TimeoutSec 30
    $run = $runs.workflow_runs | Where-Object { $_.head_sha -ceq $Commit -and $_.head_branch -ceq 'main' -and $_.conclusion -ceq 'success' } |
        Select-Object -First 1
    if (!$run) { throw "The Windows quality workflow has no passing main run for $Commit. Retry after GitHub CI passes." }
    $jobs = (Invoke-RestMethod -Uri "$api/runs/$($run.id)/jobs?per_page=100" -Headers $headers -TimeoutSec 30).jobs
    $reports = (Invoke-RestMethod -Uri "$api/runs/$($run.id)/artifacts?per_page=100" -Headers $headers -TimeoutSec 30).artifacts
    $record = [ordered]@{ headSha=$run.head_sha; run=$run.html_url; conclusion=$run.conclusion;
        jobs=@($jobs | Select-Object name,id,conclusion,html_url);
        reports=@($reports | Where-Object { !$_.expired } | Select-Object name,id,size_in_bytes) }
    $temporary = Join-Path (Split-Path -Parent $Destination) ('.ci-' + [guid]::NewGuid().ToString('N') + '.json')
    try {
        [IO.File]::WriteAllText($temporary, ($record | ConvertTo-Json -Depth 5))
        & $script:NodeBinary $script:evidenceTool --quality-report $temporary $Commit | Out-Null
        if ($LASTEXITCODE) { throw 'The GitHub run is missing required jobs or reports.' }
        [IO.File]::Move($temporary, $Destination)
    } finally { [IO.File]::Delete($temporary) }
}

$artifacts = Join-Path $RootDirectory 'artifacts'
$null = New-Item -Path $artifacts -ItemType Directory -Force
if ((Get-Item -LiteralPath $artifacts).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Build artifacts must be inside the checkout.' }
$buildLock = [IO.File]::Open((Join-Path $artifacts '.local-build.lock'), 'OpenOrCreate', 'Write', 'None')
$logging = $false
try {
    $registry = Get-Content -LiteralPath "$RootDirectory/config/apps.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    $evidenceTool = Join-Path $RootDirectory 'platform/build-evidence.mjs'
    $toolCache = Join-Path $artifacts 'build-tools'
    $null = New-Item -Path $toolCache -ItemType Directory -Force
    $tempTools = Join-Path $env:TEMP "HomeHub-Node-$($registry.node.version)"
    $cachedNode = Join-Path $toolCache "node-$($registry.node.version).exe"
    $installedNode = $Node
    $pathNode = Get-Command node.exe -CommandType Application -TotalCount 1 -ErrorAction SilentlyContinue
    $NodeBinary = Find-PinnedFile @($NodeBinary, $env:HOMEHUB_NODE_BINARY, $cachedNode,
        (Join-Path $tempTools 'node.exe'), $installedNode, $pathNode.Source) $registry.node.sha256
    if (!$NodeBinary) {
        Write-Host "Downloading pinned Node.js $($registry.node.version)..."
        $download = "$cachedNode.download"
        try {
            Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v$($registry.node.version)/win-x64/node.exe" -OutFile $download -TimeoutSec 120
            if ((FileDigest $download) -ne $registry.node.sha256) { throw 'Downloaded Node.js does not match the pinned SHA-256.' }
            Move-Item -LiteralPath $download -Destination $cachedNode -Force
            $NodeBinary = $cachedNode
        } finally { [IO.File]::Delete($download) }
    }
    $source = & $NodeBinary $evidenceTool --source | ConvertFrom-Json
    if ($LASTEXITCODE -or !$source -or $source.dirty) { throw 'Build from a clean, committed HomeHub checkout. See git status.' }
    $short = $source.commit.Substring(0, 7)
    $logPath = Join-Path $artifacts "HomeHub-build-$short-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"
    Start-Transcript -LiteralPath $logPath | Out-Null
    $logging = $true
    Write-Host "HomeHub build $($source.commit)"

    if (!$QualityReport) {
        $QualityReport = Join-Path $artifacts "HomeHub-CI-$short.json"
        if (!(Test-Path -LiteralPath $QualityReport -PathType Leaf)) { Get-SourceReport $source.commit $QualityReport }
    }
    & $NodeBinary $evidenceTool --quality-report $QualityReport $source.commit | Out-Null
    if ($LASTEXITCODE) { throw "CI evidence does not match this checkout. Check $QualityReport." }

    $targets = @('platform') + @($registry.apps.PSObject.Properties.Name)
    $needed = @(
        foreach ($id in $targets) {
            $manifest = try { Get-Content -LiteralPath (Join-Path (PackagePath $id) 'release.json') -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $null }
            $reusable = $manifest.id -ceq $id -and $manifest.commit -ceq $source.commit -and $manifest.dirty -eq $false -and
                $manifest.testsPassed -eq $true -and $manifest.verification.sourceSha256 -ceq $source.sourceSha256 -and
                !(Test-Path -LiteralPath (Join-Path (PackagePath $id) 'release.json.p7s'))
            if ($reusable) {
                & $NodeBinary "$RootDirectory/platform/verify-package.mjs" (PackagePath $id) $id --build-integrity
                $reusable = $LASTEXITCODE -eq 0
            }
            if ($reusable) { Write-Host "[$id] Reusing the verified package for $short." } else { $id }
        }
    )
    $output = Join-Path $artifacts "RC-$short"
    if ($Plan) { [pscustomobject]@{commit=$source.commit; build=$needed; output=$output} | ConvertTo-Json -Compress; return }

    if ($needed -contains 'camera') {
        $camera = try { (Get-Content -LiteralPath "$DataRoot/state/camera.json" -Raw -ErrorAction Stop | ConvertFrom-Json).active.buildId } catch { $null }
        $installed = if ($camera -cmatch '^[a-f0-9]{32}$') { Join-Path $InstallRoot "releases/camera/$camera/go2rtc.exe" }
        $cachedGo = Join-Path $toolCache "go2rtc-$($registry.go2rtc.version).exe"
        $Go2RtcBinary = Find-PinnedFile @($Go2RtcBinary, $env:HOMEHUB_GO2RTC_BINARY, $cachedGo, $installed,
            (Join-Path $tempTools 'go2rtc/go2rtc.exe'), 'C:\go2rtc_win64\go2rtc.exe') $registry.go2rtc.sha256
        if (!$Go2RtcBinary) {
            Write-Host "Downloading pinned go2rtc $($registry.go2rtc.version)..."
            $archive = "$cachedGo.zip"
            try {
                Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/AlexxIT/go2rtc/releases/download/v$($registry.go2rtc.version)/go2rtc_win64.zip" -OutFile $archive -TimeoutSec 120
                Add-Type -AssemblyName System.IO.Compression.FileSystem
                $zip = [IO.Compression.ZipFile]::OpenRead($archive)
                try {
                    $entry = $zip.GetEntry($registry.go2rtc.entry)
                    if (!$entry) { throw 'The go2rtc archive is missing the executable.' }
                    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, "$cachedGo.download", $true)
                } finally { $zip.Dispose() }
                if ((FileDigest "$cachedGo.download") -ne $registry.go2rtc.sha256) { throw 'Downloaded go2rtc does not match the pinned SHA-256.' }
                Move-Item -LiteralPath "$cachedGo.download" -Destination $cachedGo -Force
                $Go2RtcBinary = $cachedGo
            } finally { [IO.File]::Delete($archive); [IO.File]::Delete("$cachedGo.download") }
        }
    }
    $previousFFprobe = $env:HOMEHUB_FFPROBE_ARCHIVE
    try {
        $localFFprobe = Join-Path $tempTools 'ffmpeg-9.0.2-verified.7z'
        if (!$previousFFprobe -and (Test-Path -LiteralPath $localFFprobe -PathType Leaf)) { $env:HOMEHUB_FFPROBE_ARCHIVE = $localFFprobe }
        foreach ($id in $needed) {
            Write-Host "[$id] Building and testing..."
            & "$PSScriptRoot/Build.ps1" -Component $id -NodeBinary $NodeBinary -Go2RtcBinary $Go2RtcBinary
        }
        Write-Host '[distribution] Testing and packaging...'
        & "$PSScriptRoot/Package.ps1" -QualityReport $QualityReport -OutputDirectory $output
    } finally { $env:HOMEHUB_FFPROBE_ARCHIVE = $previousFFprobe }
    Invoke-Item -LiteralPath $output
} catch {
    if ($logging) { Write-Host "Build log: $logPath" }
    throw
} finally {
    if ($logging) { Stop-Transcript | Out-Null }
    $buildLock.Dispose()
}
