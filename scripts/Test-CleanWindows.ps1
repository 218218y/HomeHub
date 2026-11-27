[CmdletBinding()]
param([Parameter(Mandatory)][string]$Installer)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$source = Get-Item -LiteralPath $Installer
if ($source.PSIsContainer -or $source.Name -ne 'HomeHub-Setup.exe') { throw 'Choose a HomeHub-Setup.exe artifact.' }
if ((Get-FileHash -LiteralPath $source.FullName).Hash -ne ((Get-Content -LiteralPath ($source.FullName + '.sha256') -Raw).Trim() -split '\s+')[0]) {
    throw 'Installer SHA256 verification failed.'
}
$sandbox = (Get-Command wsb.exe -ErrorAction Stop).Source
$work = Join-Path "$root/.test-state" ('windows-sandbox-' + [guid]::NewGuid().ToString('N'))
$inputDirectory = Join-Path $work 'input'
$resultDirectory = Join-Path $work 'result'
New-Item -ItemType Directory -Path $inputDirectory,$resultDirectory | Out-Null
Copy-Item -LiteralPath $source.FullName,"$root/tests/windows-sandbox.ps1" -Destination $inputDirectory
$config = '<Configuration><Networking>Disable</Networking><VGpu>Disable</VGpu><ClipboardRedirection>Disable</ClipboardRedirection><AudioInput>Disable</AudioInput><VideoInput>Disable</VideoInput><PrinterRedirection>Disable</PrinterRedirection></Configuration>'
$created = & $sandbox start --config $config --raw | ConvertFrom-Json
$id = [guid]::Empty
if ($LASTEXITCODE -or !$created.Id -or ![guid]::TryParse($created.Id, [ref]$id)) { throw 'Windows Sandbox could not be started.' }
try {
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
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Windows Sandbox did not produce a result at $path." }
    $report = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    $report | ConvertTo-Json
    if ($report.result -ne 'passed') { throw "Clean Windows acceptance failed at $($report.stage)." }
} finally { & $sandbox stop --id $id --raw | Out-Null }
