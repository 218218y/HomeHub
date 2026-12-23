[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutputFile,
    [ValidateRange(1,10080)][int]$DurationMinutes = 4320,
    [ValidateRange(5,60)][int]$IntervalSeconds = 30,
    [ValidateRange(1,2147483647)][int]$BrowserProcessId,
    [switch]$MeasureGpu,
    [string]$NetworkAdapter
)
. "$PSScriptRoot/Common.ps1"
$cameraPort = (ReadHomeHubRegistry).ports.camera
$browserStart = if ($BrowserProcessId) {
    $browser = Get-Process -Id $BrowserProcessId -ErrorAction Stop
    try {
        if ($browser.ProcessName -notin @('chrome','msedge','firefox')) { throw 'Select the root PID of the browser used for the test.' }
        $browser.StartTime.ToUniversalTime().Ticks
    } finally { $browser.Dispose() }
}
$cameraProgram = '^' + [regex]::Escape((Join-Path $InstallRoot 'releases\camera')) + '\\[a-f0-9]{32}\\local\\camera-device\.exe$'
$path = [IO.Path]::GetFullPath($OutputFile)
$file = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
$writer = New-Object IO.StreamWriter($file, (New-Object Text.UTF8Encoding($false)))
$clock = [Diagnostics.Stopwatch]::StartNew()
$previous = @{}
$previousNetwork = $null
$samples = 0
$unavailable = 0
$metrics = @{}

function Measure-HomeHubProcess($Target, $Next, $Elapsed) {
    $record = @{ id=$Target.id; status=$Target.status; processId=$Target.processId }
    if (!$Target.processId) { return $record }
    $process = Get-Process -Id $Target.processId -ErrorAction SilentlyContinue
    if (!$process) { return $record }
    try {
        $started = $process.StartTime.ToUniversalTime().Ticks
        if ($Target.started -and $started -ne $Target.started) { return $record }
        $cpu = $process.TotalProcessorTime.TotalMilliseconds
        $record.startUtcTicks = $started
        $record.workingSetBytes = $process.WorkingSet64
        $record.privateBytes = $process.PrivateMemorySize64
        $record.handleCount = $process.HandleCount
        $record.threadCount = $process.Threads.Count
        $record.cpuMilliseconds = [math]::Round($cpu)
        $old = $previous[[int]$Target.processId]
        if ($old -and $old.Started -eq $started -and $Elapsed -gt $old.Elapsed -and $cpu -ge $old.Cpu) {
            $record.cpuDeltaMilliseconds = [math]::Round($cpu - $old.Cpu)
            $record.cpuPercent = [math]::Round(100 * ($cpu - $old.Cpu) / (($Elapsed - $old.Elapsed) * [Environment]::ProcessorCount), 2)
        }
        $Next[[int]$Target.processId] = @{ Cpu=$cpu; Started=$started; Elapsed=$Elapsed }
    } catch {
        $record.processExitedDuringSample = $true
    } finally { $process.Dispose() }
    return $record
}

function Add-Metric($Name, $Value) {
    if ($null -eq $Value) { return }
    if (!$metrics.ContainsKey($Name)) { $metrics[$Name] = New-Object 'System.Collections.Generic.List[double]' }
    $metrics[$Name].Add($Value)
}

function Measure-SoakMetric($Values) {
    $ordered = $Values.ToArray()
    [array]::Sort($ordered)
    return @{ first=$Values[0]; last=$Values[$Values.Count - 1]; samples=$Values.Count; max=$ordered[-1];
        p50=$ordered[[math]::Ceiling($ordered.Length * 0.50) - 1]; p95=$ordered[[math]::Ceiling($ordered.Length * 0.95) - 1] }
}

try {
    do {
        $at = [DateTime]::UtcNow.ToString('o')
        $status = $null
        try { $status = InvokeHomeHub 'status' | ConvertFrom-Json }
        catch { $unavailable++ }
        $processes = @()
        $cameraHealth = $null
        $gpuDecode = $null
        $network = $null
        $workerProbeAvailable = $false
        if ($status) {
            $targets = @([pscustomobject]@{ Id='platform'; ProcessId=$status.supervisorProcessId; Status='ready' }) + $status.apps
            $camera = $status.apps | Where-Object id -eq 'camera'
            $engine = $camera.dependency
            if ($engine) {
                $engineStatus = if ($engine.ready) { 'ready' } else { 'unavailable' }
                $targets += [pscustomobject]@{ Id='go2rtc'; ProcessId=$engine.processId; Status=$engineStatus }
            }
            try {
                $workers = @(Get-CimInstance Win32_Process -Filter "Name='camera-device.exe'" -ErrorAction Stop)
                foreach ($worker in $workers) {
                    if ($worker.ParentProcessId -eq $camera.processId -or $worker.ExecutablePath -match $cameraProgram) {
                        $role = if ($worker.ParentProcessId -eq $camera.processId) { 'camera-worker' } else { 'camera-worker-untracked' }
                        $targets += @{ id=$role; processId=$worker.ProcessId; status='running' }
                    }
                }
                $workerProbeAvailable = $true
            } catch { $workerProbeAvailable = $false }
            if ($BrowserProcessId) {
                try {
                    $browser = Get-Process -Id $BrowserProcessId -ErrorAction Stop
                    try { $sameBrowser = $browser.StartTime.ToUniversalTime().Ticks -eq $browserStart }
                    finally { $browser.Dispose() }
                    if ($sameBrowser) {
                        $related = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe' OR Name='firefox.exe'" -ErrorAction Stop)
                        $tree = @([int]$BrowserProcessId)
                        do {
                            $children = @($related | Where-Object { $_.ParentProcessId -in $tree -and $_.ProcessId -notin $tree })
                            $tree += @($children | ForEach-Object { [int]$_.ProcessId })
                        } while ($children.Count)
                        foreach ($browserId in $tree) {
                            $started = if ($browserId -eq $BrowserProcessId) { $browserStart }
                            $targets += @{ id='browser'; processId=$browserId; status='running'; started=$started }
                        }
                    }
                } catch { Write-Verbose 'The browser sample is missing.' }
            }
            if ($camera.processId -and $cameraPort) {
                try {
                    $device = (Invoke-RestMethod "http://127.0.0.1:$cameraPort/health" -TimeoutSec 4 -ErrorAction Stop).device
                    if ($device) {
                        $cameraHealth = @{ sessions=$device.sessions; workers=$device.processes; leases=$device.cameraLeases;
                            liveClients=$device.liveClients; archiveRequests=$device.archiveRequests; archiveCacheBytes=$device.archiveCache.bytes }
                    }
                } catch { Write-Verbose 'The Camera health sample is missing.' }
            }
            $next = @{}
            $observed = @{}
            $elapsed = $clock.Elapsed.TotalMilliseconds
            $processes = foreach ($target in $targets) {
                if ($target.processId -and $observed[[int]$target.processId]) { continue }
                if ($target.processId) { $observed[[int]$target.processId] = $true }
                Measure-HomeHubProcess $target $next $elapsed
            }
            $previous = $next
        } else { $previous = @{} }
        if ($MeasureGpu) {
            $browserIds = @($processes | Where-Object { $_.id -eq 'browser' -and $_.startUtcTicks } |
                ForEach-Object { [int]$_.processId })
            if ($browserIds.Count) {
                try {
                    $engineRows = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction Stop)
                    $gpuDecode = 0
                    foreach ($gpu in $engineRows) {
                        if ($gpu.Name -match '^pid_(\d+)_.+_engtype_VideoDecode$' -and [int]$Matches[1] -in $browserIds) {
                            $gpuDecode += [int]$gpu.UtilizationPercentage
                        }
                    }
                    Add-Metric 'browser.videoDecodeEnginePercentSum' $gpuDecode
                } catch { $gpuDecode = $null }
            }
        }
        if ($NetworkAdapter) {
            $sampleTime = $clock.Elapsed.TotalMilliseconds
            try {
                $adapter = Get-NetAdapterStatistics -Name $NetworkAdapter -ErrorAction Stop | Where-Object Name -eq $NetworkAdapter
                if ($adapter -and $previousNetwork -and $sampleTime -gt $previousNetwork.At -and
                    $adapter.ReceivedBytes -ge $previousNetwork.Received -and $adapter.SentBytes -ge $previousNetwork.Sent) {
                    $scale = 8000 / ($sampleTime - $previousNetwork.At)
                    $network = @{ receivedBitsPerSecond=[math]::Round(($adapter.ReceivedBytes - $previousNetwork.Received) * $scale);
                        sentBitsPerSecond=[math]::Round(($adapter.SentBytes - $previousNetwork.Sent) * $scale) }
                    foreach ($key in $network.Keys) { Add-Metric "adapter.$key" $network[$key] }
                }
                $previousNetwork = if ($adapter) { @{ At=$sampleTime; Received=$adapter.ReceivedBytes; Sent=$adapter.SentBytes } }
            } catch { $previousNetwork = $null }
        }
        foreach ($id in @('camera', 'go2rtc', 'camera-worker', 'camera-worker-untracked', 'browser')) {
            $rows = @($processes | Where-Object { $_.id -eq $id -and $_.startUtcTicks })
            if ($workerProbeAvailable -and $id -in @('camera-worker', 'camera-worker-untracked')) { Add-Metric "$id.count" $rows.Count }
            if (!$rows.Count) { continue }
            foreach ($field in @('workingSetBytes','privateBytes','cpuPercent','handleCount','threadCount')) {
                $values = @($rows | Where-Object { $null -ne $_[$field] } | ForEach-Object { $_[$field] })
                if ($values.Count -eq $rows.Count) { Add-Metric "$id.$field" (($values | Measure-Object -Sum).Sum) }
            }
        }
        if ($cameraHealth) {
            foreach ($key in $cameraHealth.Keys) { Add-Metric "device.$key" $cameraHealth[$key] }
        }
        $writer.WriteLine((@{ at=$at; elapsedSeconds=[math]::Round($clock.Elapsed.TotalSeconds, 2);
            available=[bool]$status; workerProbeAvailable=$workerProbeAvailable; device=$cameraHealth;
            videoDecodeEnginePercentSum=$gpuDecode; adapter=$network;
            components=@($processes) } | ConvertTo-Json -Depth 4 -Compress))
        $writer.Flush()
        $samples++
        $remaining = $DurationMinutes * 60 - $clock.Elapsed.TotalSeconds
        if ($remaining -gt 0) { Start-Sleep -Milliseconds ([int](1000 * [math]::Min($IntervalSeconds, $remaining))) }
    } while ($remaining -gt 0)
    $summary = @{}
    foreach ($key in $metrics.Keys) { $summary[$key] = Measure-SoakMetric $metrics[$key] }
    @{ file=$path; samples=$samples; unavailableSamples=$unavailable;
        elapsedSeconds=[math]::Round($clock.Elapsed.TotalSeconds, 2); metrics=$summary } | ConvertTo-Json -Depth 4
} finally { $writer.Dispose() }
