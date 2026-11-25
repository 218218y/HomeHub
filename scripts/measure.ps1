param([ValidateRange(5,300)] [int] $Seconds = 30)
$ErrorActionPreference = 'Stop'
$port = if ($env:DREAME_PORT) { [int]$env:DREAME_PORT } else { 38731 }
$listener = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen | Select-Object -First 1
$bridge = Get-Process -Id $listener.OwningProcess
if ($bridge.ProcessName -ne 'DreameBridge') { throw "The local listener on port $port is not DreameBridge." }
$cpu = $bridge.CPU
$timer = [Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Seconds $Seconds
$bridge.Refresh()
[pscustomobject]@{
    Seconds = [math]::Round($timer.Elapsed.TotalSeconds, 2)
    CpuPercentAllLogicalCores = [math]::Round(100 * ($bridge.CPU - $cpu) / $timer.Elapsed.TotalSeconds / [Environment]::ProcessorCount, 4)
    WorkingSetMiB = [math]::Round($bridge.WorkingSet64 / 1MB, 2)
    PrivateMiB = [math]::Round($bridge.PrivateMemorySize64 / 1MB, 2)
}
