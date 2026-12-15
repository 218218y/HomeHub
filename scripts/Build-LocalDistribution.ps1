[CmdletBinding()]
param([string]$NodeBinary, [string]$Go2RtcBinary, [string]$QualityReport, [switch]$Plan, [switch]$Rebuild)
$ErrorActionPreference = 'Stop'
$homeHubWebAccess = if (!$Plan) {
    . "$PSScriptRoot/WorkspaceWebAccess.ps1"
    Open-HomeHubWebAccess (Split-Path -Parent $PSScriptRoot)
}
try {
. "$PSScriptRoot/Common.ps1"
. "$PSScriptRoot/Build-Tools.ps1"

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
    $registry = ReadHomeHubRegistry
    $evidenceTool = Join-Path $RootDirectory 'platform/build-evidence.mjs'
    $toolCache = Get-BuildToolCache
    $tempTools = Join-Path $env:TEMP "HomeHub-Node-$($registry.node.version)"
    $NodeBinary = Resolve-PinnedBuildNode $registry.node $NodeBinary $Node
    $source = & $NodeBinary $evidenceTool --source | ConvertFrom-Json
    if ($LASTEXITCODE -or !$source -or $source.dirty) { throw 'Build from a clean, committed HomeHub checkout. See git status.' }
    $short = $source.commit.Substring(0, 7)
    $logPath = Join-Path $artifacts "HomeHub-build-$short-$(Get-HomeHubBuildTimestamp).log"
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
            $manifest = try {
                $package = PackagePath $id
                Get-Content -LiteralPath (Join-Path $package 'release.json') -Raw -Encoding UTF8 | ConvertFrom-Json
            } catch { $null }
            $reusable = !$Rebuild -and $env:HOMEHUB_FRESH_BUILD -ne '1' -and $manifest.id -ceq $id -and $manifest.commit -ceq $source.commit -and $manifest.dirty -eq $false -and
                $manifest.testsPassed -eq $true -and !$manifest.verification.updateCi -and $manifest.verification.sourceSha256 -ceq $source.sourceSha256 -and
                !(Test-Path -LiteralPath (Join-Path $package 'release.json.p7s'))
            if ($reusable) {
                & $NodeBinary "$RootDirectory/platform/verify-package.mjs" $package $id --build-integrity
                $reusable = $LASTEXITCODE -eq 0
            }
            if ($reusable -and $id -in 'platform','camera') {
                try {
                    & $NodeBinary $evidenceTool --component-test-report $package $id 2>$null
                    $reusable = $LASTEXITCODE -eq 0
                } catch { $reusable = $false }
                if (!$reusable) { Write-Host "[$id] Rebuilding because the cached test report does not meet the release requirements." }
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
        Assert-BuildToolCacheFile $cachedGo
        $Go2RtcBinary = Find-PinnedFile @($Go2RtcBinary, $env:HOMEHUB_GO2RTC_BINARY, $cachedGo, $installed,
            (Join-Path $tempTools 'go2rtc/go2rtc.exe'), 'C:\go2rtc_win64\go2rtc.exe') $registry.go2rtc.sha256
        if (!$Go2RtcBinary) {
            Write-Host "Downloading pinned go2rtc $($registry.go2rtc.version)..."
            $archive = Resolve-PinnedDownload "go2rtc-$($registry.go2rtc.version).zip" "https://github.com/AlexxIT/go2rtc/releases/download/v$($registry.go2rtc.version)/go2rtc_win64.zip" $registry.go2rtc.windowsArchive.sha256 'HOMEHUB_GO2RTC_BINARY'
            $temporary = Join-Path $toolCache ('.go2rtc-' + [guid]::NewGuid().ToString('N') + '.download')
            try {
                ExpandPinnedGo2RtcArchive $archive $temporary $registry.go2rtc
                $lock = OpenHomeHubArtifacts -Write
                try {
                    Assert-BuildToolCacheFile $cachedGo
                    if (!(Find-PinnedFile @($cachedGo) $registry.go2rtc.sha256)) {
                        if ([IO.File]::Exists($cachedGo)) { [IO.File]::Replace($temporary, $cachedGo, [NullString]::Value) }
                        else { [IO.File]::Move($temporary, $cachedGo) }
                    }
                } finally { if ($lock) { $lock.Dispose() } }
                $Go2RtcBinary = $cachedGo
            } finally { [IO.File]::Delete($temporary) }
        }
    }
    foreach ($id in $needed) {
        Write-Host "[$id] Building and testing..."
        & "$PSScriptRoot/Build.ps1" -Component $id -NodeBinary $NodeBinary -Go2RtcBinary $Go2RtcBinary
    }
    Write-Host '[distribution] Testing and packaging...'
    & "$PSScriptRoot/Package.ps1" -QualityReport $QualityReport -OutputDirectory $output
    Invoke-Item -LiteralPath $output
} catch {
    if ($logging) { Write-Host "Build log: $logPath" }
    throw
} finally {
    if ($logging) { Stop-Transcript | Out-Null }
    $buildLock.Dispose()
}
} finally {
    if ($homeHubWebAccess) { $homeHubWebAccess.Dispose() }
}
