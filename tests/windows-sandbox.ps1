$ErrorActionPreference = 'Stop'
$env:HOMEHUB_TEST_LOCAL_ONLY = '1'
$env:Path = "$env:SystemRoot\System32;$env:SystemRoot\System32\WindowsPowerShell\v1.0;$env:SystemRoot"
$data = Join-Path $env:LOCALAPPDATA 'HomeHub'
$install = Join-Path $env:LOCALAPPDATA 'Programs\HomeHub'
$mountedInstaller = 'C:\HomeHubInput\HomeHub-Setup.exe'
$setup = Join-Path $env:TEMP 'HomeHubAcceptance/HomeHub-Setup.exe'
$result = 'C:\HomeHubResult'
$stage = 'before-install'
$started = Get-Date
$report = [ordered]@{ result='failed'; windows=[Environment]::OSVersion.Version.ToString(); ready=@(); ffprobe=$false }

function InvokeGui([string]$Executable, [string[]]$Parameters) {
    $program = Start-Process -FilePath $Executable -ArgumentList $Parameters -WindowStyle Hidden -PassThru
    try {
        if (!$program.WaitForExit(300000) -or $program.ExitCode) {
            throw "$([IO.Path]::GetFileName($Executable)) failed during $stage."
        }
    } finally { $program.Dispose() }
}

try {
    if ((Test-Path -LiteralPath $install) -or (Test-Path -LiteralPath $data)) { throw 'Sandbox was not clean.' }
    $stage = 'stage-installer'
    New-Item -ItemType Directory -Path (Split-Path -Parent $setup) | Out-Null
    Copy-Item -LiteralPath $mountedInstaller -Destination $setup
    $hash = ((Get-Content -LiteralPath "$mountedInstaller.sha256" -Raw).Trim() -split '\s+')[0]
    if ($hash -notmatch '^[a-fA-F0-9]{64}$' -or (Get-FileHash -LiteralPath $setup).Hash -ne $hash) {
        throw 'The staged installer SHA256 differs from the supplied checksum.'
    }
    $publisherPin = 'C:\HomeHubInput\publisher-pin'
    if (Test-Path -LiteralPath $publisherPin -PathType Leaf) {
        New-Item -ItemType Directory -Path $data | Out-Null
        Copy-Item -LiteralPath $publisherPin -Destination (Join-Path $data 'release-publisher.sha256')
    }
    $stage = 'install-all'
    InvokeGui $setup @('--quiet')
    $stage = 'launch'
    InvokeGui "$install\HomeHub.exe" @('--check')
    $selected = (Get-Content -LiteralPath "$install\platform.active" -Raw).Trim()
    $runtime = Join-Path $install "runtime\$selected"
    $status = & "$runtime\node.exe" --no-warnings "$runtime\cli.mjs" status | ConvertFrom-Json
    if ($LASTEXITCODE) { throw 'Failed to read HomeHub status in Sandbox.' }
    $report.ready = @($status.apps | Where-Object status -eq 'ready' | ForEach-Object id)
    if (($report.ready -join ',') -ne 'hub,camera,dreame,climate,lighting,switcher') { throw 'Not all applications reached ready.' }
    $report.ffprobe = (& "$runtime\ffprobe.exe" -version | Select-Object -First 1) -match '^ffprobe version'
    if (!$report.ffprobe) { throw 'Bundled ffprobe is unavailable.' }
    $stage = 'uninstall'
    InvokeGui $setup @('--uninstall','--quiet')
    if ((Test-Path -LiteralPath $install) -or !(Test-Path -LiteralPath $data -PathType Container)) {
        throw 'Uninstall did not remove code and preserve user data.'
    }
    $report.result = 'passed'
} catch {
    $report.failure = $_.Exception.Message
    $native = $_.Exception.GetBaseException()
    if ($native -is [ComponentModel.Win32Exception]) { $report.nativeError = $native.NativeErrorCode }
    $report.codeIntegrity = @(Get-WinEvent -FilterHashtable @{
        LogName='Microsoft-Windows-CodeIntegrity/Operational'; Id=3004,3033,3076,3077,3089; StartTime=$started
    } -MaxEvents 20 -ErrorAction SilentlyContinue | ForEach-Object {
        $details = @{}
        ([xml]$_.ToXml()).Event.EventData.Data | ForEach-Object { $details[$_.Name] = $_.'#text' }
        if ($details.FileName -match 'HomeHub|DreameBridge|SwitcherLocal|TadiranClimate|HomeLighting') {
            [ordered]@{ id=$_.Id; file=($details.FileName -split '\\')[-1]; policy=$details.PolicyName; policyId=$details.PolicyId;
                status=$details.Status; signatureError=$details.VerificationError }
        }
    })
    $report.appLocker = @(Get-WinEvent -FilterHashtable @{
        LogName='Microsoft-Windows-AppLocker/MSI and Script'; Id=8028,8029,8036,8038; StartTime=$started
    } -MaxEvents 20 -ErrorAction SilentlyContinue | ForEach-Object {
        $details = @{}
        ([xml]$_.ToXml()).Event.EventData.Data | ForEach-Object { $details[$_.Name] = $_.'#text' }
        if ($details.FilePath -match 'HomeHub') {
            [ordered]@{ id=$_.Id; file=($details.FilePath -split '\\')[-1]; rule=$details.RuleId }
        }
    })
    $errorLog = Join-Path $data 'setup-error.log'
    if (Test-Path -LiteralPath $errorLog -PathType Leaf) {
        $report.installerError = (Get-Content -LiteralPath $errorLog -Tail 8) -join [Environment]::NewLine
    }
    $hostLog = Join-Path $data 'host.log'
    if (Test-Path -LiteralPath $hostLog -PathType Leaf) {
        $report.supervisorHost = (Get-Content -LiteralPath $hostLog -Tail 8) -join [Environment]::NewLine
    }
    $platformPointer = Join-Path $install 'platform.active'
    if (Test-Path -LiteralPath $platformPointer -PathType Leaf) {
        $selected = (Get-Content -LiteralPath $platformPointer -Raw).Trim()
        $runtime = Join-Path $install "runtime\$selected"
        if (Test-Path -LiteralPath "$runtime\node.exe") {
            $report.nodeVersion = & "$runtime\node.exe" --version 2>&1 | Out-String
            $report.nodeStatus = $LASTEXITCODE
        }
        if (Test-Path -LiteralPath "$runtime\Watch.ps1") {
            $watchError = Join-Path $env:TEMP 'homehub-watch-test.log'
            $watchArguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}\Watch.ps1" -InstallRoot "{1}" -DataRoot "{2}"' -f $runtime,$install,$data
            $watch = Start-Process -FilePath 'powershell.exe' -ArgumentList $watchArguments -WindowStyle Hidden -PassThru -RedirectStandardError $watchError
            try {
                $null = $watch.WaitForExit(10000)
                $report.watchError = (Get-Content -LiteralPath $watchError -Tail 15 -ErrorAction SilentlyContinue) -join [Environment]::NewLine
            } finally { $watch.Dispose() }
        }
    }
} finally {
    $report.stage = $stage
    $report | ConvertTo-Json | Set-Content -LiteralPath "$result\pending.json" -Encoding UTF8
    Move-Item -LiteralPath "$result\pending.json" -Destination "$result\result.json"
}
