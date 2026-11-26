param([ValidateRange(5,300)] [int] $Seconds = 30)
$ErrorActionPreference = 'Stop'
$port = if ($env:DREAME_PORT) { [int]$env:DREAME_PORT } else { 38731 }
$url = "http://127.0.0.1:$port/health"
$health = Invoke-RestMethod -Uri $url -TimeoutSec 3
if ($health.service -ne 'dreame-bridge') { throw "The local listener on port $port is not DreameBridge." }
$owner = if ($health.processId) { $health.processId } else {
    (Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen | Select-Object -First 1).OwningProcess
}
$bridge = Get-Process -Id $owner
if ($bridge.ProcessName -ne 'DreameBridge') { throw "The local listener on port $port is not DreameBridge." }
$cpu = $bridge.CPU
$timer = [Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Seconds $Seconds
$bridge.Refresh()
$elapsed = $timer.Elapsed.TotalSeconds
$idleCpu = $bridge.CPU - $cpu
$workingSet = $bridge.WorkingSet64
$privateMemory = $bridge.PrivateMemorySize64
$latencies = @(for ($i = 0; $i -lt 20; $i++) {
    $request = [Diagnostics.Stopwatch]::StartNew()
    $null = Invoke-RestMethod -Uri $url -TimeoutSec 3
    $request.Elapsed.TotalMilliseconds
}) | Sort-Object
[pscustomobject]@{
    Seconds = [math]::Round($elapsed, 2)
    CpuPercentAllLogicalCores = [math]::Round(100 * $idleCpu / $elapsed / [Environment]::ProcessorCount, 4)
    WorkingSetMiB = [math]::Round($workingSet / 1MB, 2)
    PrivateMiB = [math]::Round($privateMemory / 1MB, 2)
    HealthP50Millis = [math]::Round(($latencies[9] + $latencies[10]) / 2, 2)
    HealthP95Millis = [math]::Round($latencies[18], 2)
}
