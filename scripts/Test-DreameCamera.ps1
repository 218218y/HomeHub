# A supervised trial: the L20 Ultra takes up to five photos with its own command. Dreame control in
# HomeHub pauses meanwhile. The camera code is typed hidden and reaches only the local engine.
. "$PSScriptRoot/Common.ps1"

function Read-CameraCode {
    $code = Read-Host 'Camera PIN from the Dreamehome app, 4 digits (hidden)' -AsSecureString
    $repeat = Read-Host 'The same PIN again' -AsSecureString
    try {
        # The robot locks its camera after a few wrong codes, so a typing mistake must stop here.
        $first = [Net.NetworkCredential]::new('', $code).Password
        if ($first -cnotmatch '^[0-9]{4}$') { throw 'The PIN must have 4 digits. Nothing was sent.' }
        if ($first -cne [Net.NetworkCredential]::new('', $repeat).Password) { throw 'The two entries differ. Nothing was sent.' }
        $first
    } finally { $code.Dispose(); $repeat.Dispose() }
}

function Read-DreameState { Get-Content -LiteralPath (Join-Path $DataRoot 'state/dreame.json') -Raw -Encoding UTF8 | ConvertFrom-Json }

function Invoke-CameraTrial([string]$Code, [string]$Output) {
    $active = (Read-DreameState).active
    if ($active.buildId -cnotmatch '^[a-f0-9]{32}$' -or $active.generation -cnotmatch '^[a-f0-9]{32}$') { throw 'The active Dreame installation is not recorded.' }
    $info = New-Object Diagnostics.ProcessStartInfo (Join-Path $InstallRoot "releases/dreame/$($active.buildId)/DreameBridge.exe")
    $info.Arguments = '--camera-qualification'
    $info.UseShellExecute = $false
    $info.RedirectStandardInput = $true
    $info.EnvironmentVariables['DREAME_QUALIFICATION_DATA'] = Join-Path $DataRoot "apps/dreame/$($active.generation)"
    $info.EnvironmentVariables['DREAME_CAMERA_OUTPUT'] = $Output
    # An engine from before this trial ignores the option and would start serving. Port 0 makes it refuse.
    $info.EnvironmentVariables['DREAME_PORT'] = '0'
    $process = [Diagnostics.Process]::Start($info)
    try {
        $process.StandardInput.WriteLine($Code)
        $process.StandardInput.Close()
        $process.WaitForExit()
        if ($process.ExitCode) { throw 'The trial did not run. If the line above names DREAME_PORT, run "Update.cmd changed" first.' }
    } finally { $process.Dispose() }
}

Write-Host 'Before starting: the L20 stands idle, off its dock, in a lit room, and the Dreamehome app is closed.'
if ((Read-Host 'Enter YES when this is so') -cne 'YES') { throw 'Cancelled. Nothing was sent.' }
$code = Read-CameraCode
$output = Join-Path $DataRoot ('dreame-camera-trial/' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $output | Out-Null
StartHomeHubSupervisor
$wasRunning = (Read-DreameState).desired -ceq 'running'
Write-Host 'Pausing Dreame in HomeHub...'
InvokeHomeHub 'stop' @('dreame') | Out-Null
try { Invoke-CameraTrial $code $output }
finally {
    $code = $null
    if ($wasRunning) {
        Write-Host 'Starting Dreame in HomeHub again...'
        InvokeHomeHub 'start' @('dreame') | Out-Null
    }
}
Write-Host "Photos and report.json: $output"
Start-Process -FilePath explorer.exe -ArgumentList ('"' + $output + '"')
