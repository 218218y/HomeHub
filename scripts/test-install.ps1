param(
    [Parameter(Mandatory)][string] $Package,
    [Parameter(Mandatory)][string] $Previous
)
$ErrorActionPreference = 'Stop'
$Package = (Resolve-Path -LiteralPath $Package).Path
$Previous = (Resolve-Path -LiteralPath $Previous).Path
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$sandbox = Join-Path $temp ('dreame-install-test-' + [guid]::NewGuid().ToString('N'))
$profile = Join-Path $sandbox 'profile'
$installed = Join-Path $profile 'Programs\DreameWebControl\DreameBridge.exe'
$savedEnv = @{}
foreach ($key in 'LOCALAPPDATA', 'DREAME_DATA_DIR', 'DREAME_PORT', 'DREAME_WEB_DIR') {
    $savedEnv[$key] = [Environment]::GetEnvironmentVariable($key)
}
$env:LOCALAPPDATA = $profile
$env:DREAME_DATA_DIR = Join-Path $profile 'DreameWebControl'

function Get-TestPort {
    $socket = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback), 0
    $socket.Start()
    try { $socket.LocalEndpoint.Port } finally { $socket.Stop() }
}

function Get-TestHealth {
    $state = Invoke-RestMethod -Uri "http://127.0.0.1:$env:DREAME_PORT/health" -TimeoutSec 3
    if ($state.service -ne 'dreame-bridge' -or $state.apiVersion -ne 1) { throw 'Unexpected service response.' }
    $state
}

$env:DREAME_PORT = Get-TestPort
New-Item -ItemType Directory -Path $profile -Force | Out-Null
$supervisor = $null
$second = $null
try {
    Expand-Archive -LiteralPath $Previous -DestinationPath (Join-Path $sandbox 'previous')
    Expand-Archive -LiteralPath $Package -DestinationPath (Join-Path $sandbox 'current')
    Expand-Archive -LiteralPath $Package -DestinationPath (Join-Path $sandbox 'broken')
    $old = Join-Path $sandbox 'previous\DreameWebControl-Windows-x64'
    $current = Join-Path $sandbox 'current\DreameWebControl-Windows-x64'
    $broken = Join-Path $sandbox 'broken\DreameWebControl-Windows-x64'
    $installer = Join-Path $current 'install.ps1'
    & (Join-Path $old 'install.ps1') -NoIntegration -NoLaunch
    & (Join-Path (Split-Path $installed) 'start.ps1') -Background -NoBrowser
    $oldVersion = (Get-TestHealth).version
    New-Item -Path $env:DREAME_DATA_DIR -ItemType Directory -Force | Out-Null
    $sentinel = Join-Path $env:DREAME_DATA_DIR 'test-user-data'
    Set-Content -LiteralPath $sentinel -Value 'preserved'

    & $installer -NoIntegration -NoBrowser
    $version = (Get-Content -LiteralPath (Join-Path $current 'dist\version.json') -Raw | ConvertFrom-Json).version
    $health = Get-TestHealth
    if ($health.version -ne $version -or $version -eq $oldVersion) { throw 'Upgrade did not serve the expected release.' }
    Write-Output "Verified upgrade $oldVersion to $version"

    $installedDir = Split-Path $installed
    $primaryPort = $env:DREAME_PORT
    $env:DREAME_PORT = Get-TestPort
    try {
        $second = Start-Process -FilePath $installed -WorkingDirectory $installedDir -WindowStyle Hidden -PassThru
        if (!$second.WaitForExit(5000) -or $second.ExitCode -eq 0) { throw 'A second bridge opened the same data directory.' }
    } finally { $env:DREAME_PORT = $primaryPort }
    Write-Output 'Verified exclusive data directory across ports'

    $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $launcher = Join-Path $installedDir 'start.ps1'
    $supervisor = Start-Process -FilePath $windowsPowerShell -WindowStyle Hidden -PassThru -ArgumentList (
        '-NoProfile -ExecutionPolicy Bypass -File "{0}" -Supervised -NoBrowser' -f $launcher)
    Start-Sleep -Seconds 2
    $adopted = Get-TestHealth
    if ($supervisor.HasExited -or $adopted.processId -ne $health.processId) { throw 'Supervisor did not adopt the existing process.' }
    $bridge = Get-Process -Id $adopted.processId
    if ($bridge.Path -ne $installed) { throw 'Unexpected bridge path.' }
    Stop-Process -Id $bridge.Id
    if (!$supervisor.WaitForExit(5000) -or $supervisor.ExitCode -ne 1) { throw 'Supervisor did not report the bridge exit.' }
    & $launcher -Background -NoBrowser
    $health = Get-TestHealth
    Write-Output 'Verified supervision of an existing process and exit reporting'

    $brokenManifest = Join-Path $broken 'dist\version.json'
    $manifest = Get-Content -LiteralPath $brokenManifest -Raw | ConvertFrom-Json
    $manifest.files += 'assets/absent.js'
    $manifest | ConvertTo-Json | Set-Content -LiteralPath $brokenManifest -Encoding ascii
    $failed = $false
    try { & (Join-Path $broken 'install.ps1') -NoIntegration -NoBrowser }
    catch { $failed = $true }
    $restored = Get-TestHealth
    if (!$failed -or $restored.version -ne $version -or $restored.processId -eq $health.processId) {
        throw 'A failed startup did not restore and restart the previous installation.'
    }
    Write-Output 'Verified automatic rollback after asset-check startup failure'

    & $installer -Rollback -NoIntegration -NoBrowser
    if ((Get-TestHealth).version -ne $oldVersion -or (Get-Content -LiteralPath $sentinel) -ne 'preserved') {
        throw 'Manual rollback or data preservation failed.'
    }
    Write-Output 'Verified manual rollback and preserved data'
} finally {
    foreach ($process in $supervisor, $second) {
        if ($process -and !$process.HasExited) { Stop-Process -Id $process.Id -ErrorAction SilentlyContinue }
    }
    Get-Process -Name DreameBridge -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $installed } | ForEach-Object {
        Stop-Process -Id $_.Id -ErrorAction SilentlyContinue
        $null = $_.WaitForExit(5000)
    }
    foreach ($key in $savedEnv.Keys) { [Environment]::SetEnvironmentVariable($key, $savedEnv[$key]) }
    $folder = Get-Item -LiteralPath $sandbox -ErrorAction SilentlyContinue
    if ($folder -and $folder.FullName -eq $sandbox -and $folder.Parent.FullName -eq $temp -and
        -not ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $folder.FullName -Force -Recurse
    }
}
