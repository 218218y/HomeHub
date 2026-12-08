[CmdletBinding()]
param([Parameter(Mandatory)][string]$Installer, [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$PublisherPin)
. "$PSScriptRoot/Common.ps1"
. "$PSScriptRoot/WorkspaceStorage.ps1"
$sandbox = (Get-Command wsb.exe -ErrorAction Stop).Source
$work = Join-Path "$RootDirectory/.test-state" ('windows-sandbox-' + [guid]::NewGuid().ToString('N'))
$inputDirectory = Join-Path $work 'input'
$resultDirectory = Join-Path $work 'result'
$id = [guid]::Empty
try {
    $lock = OpenHomeHubArtifacts
    try {
        $source = Get-Item -LiteralPath $Installer
        if ($source.PSIsContainer -or $source.Name -ne 'HomeHub-Setup.exe') { throw 'Choose a HomeHub-Setup.exe artifact.' }
        if ((FileDigest $source.FullName) -ne ((Get-Content -LiteralPath ($source.FullName + '.sha256') -Raw).Trim() -split '\s+')[0]) {
            throw 'Installer SHA256 verification failed.'
        }
        New-Item -ItemType Directory -Path $inputDirectory,$resultDirectory | Out-Null
        Copy-Item -LiteralPath $source.FullName,($source.FullName + '.sha256'),"$RootDirectory/tests/windows-sandbox.ps1","$PSScriptRoot/Assert-FFprobe.ps1" -Destination $inputDirectory
        if ($PublisherPin) { Set-Content -LiteralPath "$inputDirectory/publisher-pin" -Value $PublisherPin -Encoding ASCII }
    } finally { if ($lock) { $lock.Dispose() } }
    $config = '<Configuration><Networking>Disable</Networking><VGpu>Disable</VGpu><ClipboardRedirection>Disable</ClipboardRedirection><AudioInput>Disable</AudioInput><VideoInput>Disable</VideoInput><PrinterRedirection>Disable</PrinterRedirection></Configuration>'
    $created = & $sandbox start --config $config --raw | ConvertFrom-Json
    if ($LASTEXITCODE -or !$created.Id -or ![guid]::TryParse($created.Id, [ref]$id)) { throw 'Windows Sandbox could not be started.' }
    & $sandbox share --id $id --host-path $inputDirectory --sandbox-path 'C:\HomeHubInput' --raw | Out-Null
    if ($LASTEXITCODE) { throw 'Could not mount the installer in Sandbox.' }
    & $sandbox share --id $id --host-path $resultDirectory --sandbox-path 'C:\HomeHubResult' --allow-write --raw | Out-Null
    if ($LASTEXITCODE) { throw 'Could not mount the result directory in Sandbox.' }
    Start-Process -FilePath $sandbox -ArgumentList @('connect','--id',[string]$id) -WindowStyle Hidden
    $guestCommand = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\HomeHubInput\windows-sandbox.ps1'
    $connectUntil = [DateTime]::UtcNow.AddSeconds(65)
    do {
        $response = & $sandbox exec --id $id --run-as ExistingLogin --command $guestCommand --raw 2>&1
        if (!$LASTEXITCODE) { break }
        Start-Sleep -Seconds 3
    } while ([DateTime]::UtcNow -lt $connectUntil)
    if ($LASTEXITCODE) { throw "Windows Sandbox did not start the acceptance script. $response" }
    $time = [DateTime]::UtcNow.AddMinutes(12)
    $path = Join-Path $resultDirectory 'result.json'
    while (!(Test-Path -LiteralPath $path -PathType Leaf) -and [DateTime]::UtcNow -lt $time) { Start-Sleep -Seconds 2 }
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw 'Windows Sandbox did not produce an acceptance result.' }
    $report = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    $report | ConvertTo-Json
    if ($report.result -ne 'passed') { throw "Clean Windows acceptance failed at $($report.stage)." }
} finally {
    if ($id -ne [guid]::Empty) { & $sandbox stop --id $id --raw | Out-Null }
    $entry = Get-Item -LiteralPath $work -Force -ErrorAction SilentlyContinue
    if ($entry) { Remove-WorkspaceEntry $entry -Apply | Out-Null }
}
