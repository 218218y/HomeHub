$ErrorActionPreference = 'Stop'
$env:HOMEHUB_TEST_LOCAL_ONLY = '1'
$env:Path = "$env:SystemRoot\System32;$env:SystemRoot\System32\WindowsPowerShell\v1.0;$env:SystemRoot"
$data = Join-Path $env:LOCALAPPDATA 'HomeHub'
$install = Join-Path $env:LOCALAPPDATA 'Programs\HomeHub'
$setup = 'C:\HomeHubInput\HomeHub-Setup.exe'
$result = 'C:\HomeHubResult'
$stage = 'before-install'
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
