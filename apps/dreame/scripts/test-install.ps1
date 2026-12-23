# The shortcut check runs functions of install.ps1 with replaced scheduler commands. They read its variables.
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidOverwritingBuiltInCmdlets', '', Justification = 'A simulated scheduler failure')]
[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSUseDeclaredVarsMoreThanAssignments', '', Justification = 'Read by functions of install.ps1')]
param(
    [Parameter(Mandatory)][string] $Package,
    [Parameter(Mandatory)][string] $Previous,
    [switch] $TaskScheduler
)
$ErrorActionPreference = 'Stop'
$Package = (Resolve-Path -LiteralPath $Package).Path
$Previous = (Resolve-Path -LiteralPath $Previous).Path
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$sandbox = Join-Path $temp ('dreame-install-test-' + [guid]::NewGuid().ToString('N'))
$profileRoot = Join-Path $sandbox 'profile'
$installed = Join-Path $profileRoot 'Programs\DreameWebControl\DreameBridge.exe'
$savedEnv = @{}
foreach ($key in 'LOCALAPPDATA', 'DREAME_DATA_DIR', 'DREAME_PORT', 'DREAME_WEB_DIR') {
    $savedEnv[$key] = [Environment]::GetEnvironmentVariable($key)
}
$env:LOCALAPPDATA = $profileRoot
$env:DREAME_DATA_DIR = Join-Path $profileRoot 'DreameWebControl'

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

function Wait-Supervised([int] $DifferentFrom, [int] $Seconds) {
    $lastFailure = ''
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt $Seconds) {
        try {
            $state = Get-TestHealth
            if ($state.supervised -and $state.processId -ne $DifferentFrom) { return $state }
        } catch { $lastFailure = $_.Exception.Message }
        Start-Sleep -Milliseconds 500
    }
    throw "The isolated bridge did not report active supervision in time. $lastFailure"
}

$env:DREAME_PORT = Get-TestPort
New-Item -ItemType Directory -Path $profileRoot -Force | Out-Null
$supervisor = $null
$second = $null
$probeTask = $null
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
        '-NoProfile -ExecutionPolicy Bypass -File "{0}" -Supervised -NoBrowser -SupervisorRetrySeconds 2' -f $launcher)
    $adopted = Wait-Supervised 0 8
    if ($supervisor.HasExited -or $adopted.processId -ne $health.processId) { throw 'Supervisor did not adopt the existing process.' }
    $bridge = Get-Process -Id $adopted.processId
    if ($bridge.Path -ne $installed) { throw 'Unexpected bridge path.' }
    Stop-Process -Id $bridge.Id
    $restarted = Wait-Supervised $adopted.processId 12
    $restartedBridge = Get-Process -Id $restarted.processId
    if ($restartedBridge.Path -ne $installed -or $supervisor.HasExited) { throw 'The supervisor did not recover the bridge.' }
    Stop-Process -Id $supervisor.Id
    Stop-Process -Id $restartedBridge.Id
    $null = $restartedBridge.WaitForExit(5000)
    & $launcher -Background -NoBrowser
    $health = Get-TestHealth
    if ($health.supervised) { throw 'The restarted bridge inherited an old supervisor heartbeat.' }
    Write-Output 'Verified supervision of an existing process and recovery after a crash'

    if ($TaskScheduler) {
        # Run the production fallback with actual Windows shortcuts in the isolated
        # directory and a simulated registration error. Leave personal shortcuts alone.
        & {
            $installerAst = [System.Management.Automation.Language.Parser]::ParseFile($installer, [ref]$null, [ref]$null)
            $functions = $installerAst.FindAll({
                param($node)
                $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
                    $node.Name -in 'Write-Shortcut', 'Set-Integration'
            }, $false)
            . ([scriptblock]::Create(($functions.Extent.Text -join [Environment]::NewLine)))
            $target = $installedDir
            $quietLauncher = Join-Path $target 'StartHidden.vbs'
            $scriptHost = Join-Path $env:SystemRoot 'System32\wscript.exe'
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
            $taskName = 'Dreame isolated fallback ' + [guid]::NewGuid()
            $desktop = Join-Path $sandbox 'Desktop.lnk'
            $startup = Join-Path $sandbox 'Startup.lnk'
            function Register-ScheduledTask { throw 'Simulated registration failure' }
            function Get-ScheduledTask { return $null }
            Set-Integration
            $shell = New-Object -ComObject WScript.Shell
            $shortcut = $shell.CreateShortcut($startup)
            if (!(Test-Path -LiteralPath $desktop) -or $shortcut.TargetPath -ne $scriptHost -or
                $shortcut.Arguments -notlike '*/quiet') { throw 'The Startup fallback is incorrect.' }
            Write-Output 'Verified isolated Windows shortcuts after simulated task registration failure'
        }

        $probeTask = 'Dreame isolated test ' + [guid]::NewGuid()
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $runner = Join-Path $sandbox 'supervise.ps1'
        $runnerLog = Join-Path $sandbox 'supervise-error.txt'
        $script = @(
            '$env:DREAME_PORT = ''{0}''' -f $env:DREAME_PORT
            '$env:DREAME_DATA_DIR = ''{0}''' -f $env:DREAME_DATA_DIR.Replace("'", "''")
            '$ErrorActionPreference = ''Stop'''
            'try {'
            '& ''{0}'' -Supervised -NoBrowser -SupervisorRetrySeconds 2' -f $launcher.Replace("'", "''")
            'exit $LASTEXITCODE'
            '} catch {'
            '  $_.Exception.Message | Set-Content -LiteralPath ''{0}''' -f $runnerLog.Replace("'", "''")
            '  exit 1'
            '}'
        ) -join [Environment]::NewLine
        # Windows PowerShell 5.1 needs a BOM to read user paths in UTF-8.
        [IO.File]::WriteAllText($runner, $script, [Text.UTF8Encoding]::new($true))
        $action = New-ScheduledTaskAction -Execute $windowsPowerShell -Argument (
            '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}"' -f $runner)
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
        $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
        $options = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Register-ScheduledTask -TaskName $probeTask -Action $action -Trigger $trigger -Principal $principal -Settings $options | Out-Null
        Start-ScheduledTask -TaskName $probeTask
        try { $running = Wait-Supervised 0 12 }
        catch {
            Get-ScheduledTask -TaskName $probeTask | Select-Object State | Out-Host
            Get-ScheduledTaskInfo -TaskName $probeTask | Select-Object LastTaskResult, LastRunTime | Out-Host
            if (Test-Path -LiteralPath $runnerLog) { Get-Content -LiteralPath $runnerLog | Out-Host }
            throw 'The registered test task failed to start its supervisor.'
        }
        if ($running.processId -ne $health.processId) { throw 'The test task did not adopt the existing bridge.' }
        for ($crash = 0; $crash -le 5; $crash++) {
            $bridge = Get-Process -Id $running.processId
            if ($bridge.Path -ne $installed) { throw 'Unexpected process in the test task.' }
            Stop-Process -Id $bridge.Id
            if ($crash -lt 5) { $running = Wait-Supervised $running.processId 12 }
        }
        Start-Sleep -Seconds 5
        $state = Get-ScheduledTask -TaskName $probeTask
        $last = Get-ScheduledTaskInfo -TaskName $probeTask
        if ($state.State -ne 'Ready' -or $last.LastTaskResult -ne 1) {
            throw 'The supervisor did not stop after exhausting its five restarts.'
        }
        Unregister-ScheduledTask -TaskName $probeTask -Confirm:$false
        $probeTask = $null
        & $launcher -Background -NoBrowser
        $health = Get-TestHealth
        if ($health.supervised) { throw 'The manual restart should report that no supervisor is attached.' }
        Write-Output 'Verified Windows Task Scheduler registration, five supervised restarts and bounded exhaustion'
    }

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
    & $installer -Uninstall -NoIntegration
    if ((Test-Path -LiteralPath $installed) -or (Get-Content -LiteralPath $sentinel) -ne 'preserved') {
        throw 'Uninstall failed to remove the application or removed the data.'
    }
    Write-Output 'Verified uninstall with preserved user data'
} finally {
    if ($probeTask) {
        Stop-ScheduledTask -TaskName $probeTask -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $probeTask -Confirm:$false -ErrorAction SilentlyContinue
    }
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
