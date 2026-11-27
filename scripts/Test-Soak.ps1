[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutputFile,
    [ValidateRange(1,10080)][int]$DurationMinutes = 4320,
    [ValidateRange(5,60)][int]$IntervalSeconds = 30
)
. "$PSScriptRoot/Common.ps1"
$path = [IO.Path]::GetFullPath($OutputFile)
$file = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
$writer = New-Object IO.StreamWriter($file, (New-Object Text.UTF8Encoding($false)))
$clock = [Diagnostics.Stopwatch]::StartNew()
$previous = @{}
$samples = 0
$unavailable = 0
try {
    do {
        $at = [DateTime]::UtcNow.ToString('o')
        $status = $null
        try { $status = InvokeHomeHub 'status' | ConvertFrom-Json }
        catch { $unavailable++ }
        $processes = @()
        if ($status) {
            $targets = @([pscustomobject]@{ Id='platform'; ProcessId=$status.supervisorProcessId; Status='ready' }) + $status.apps
            $engine = ($status.apps | Where-Object id -eq 'camera').dependency
            if ($engine) {
                $engineStatus = if ($engine.ready) { 'ready' } else { 'unavailable' }
                $targets += [pscustomobject]@{ Id='go2rtc'; ProcessId=$engine.processId; Status=$engineStatus }
            }
            $next = @{}
            $processes = foreach ($target in $targets) {
                $sample = @{ id=$target.id; status=$target.status; processId=$target.processId }
                if ($target.processId) {
                    $process = Get-Process -Id $target.processId -ErrorAction SilentlyContinue
                    if ($process) {
                        try {
                            $started = $process.StartTime.ToUniversalTime().Ticks
                            $cpu = $process.TotalProcessorTime.TotalMilliseconds
                            $sample.workingSetBytes = $process.WorkingSet64
                            $sample.privateBytes = $process.PrivateMemorySize64
                            $sample.cpuMilliseconds = [math]::Round($cpu)
                            $old = $previous[$target.id]
                            if ($old -and $old.Started -eq $started -and $old.ProcessId -eq $target.processId) {
                                $sample.cpuDeltaMilliseconds = [math]::Round($cpu - $old.Cpu)
                            }
                            $next[$target.id] = @{ Cpu=$cpu; ProcessId=$target.processId; Started=$started }
                        } catch {
                            # The process may exit between the status response and this sample.
                            $sample.processExitedDuringSample = $true
                        } finally { $process.Dispose() }
                    }
                }
                $sample
            }
            $previous = $next
        } else { $previous = @{} }
        $writer.WriteLine((@{ at=$at; elapsedSeconds=[math]::Round($clock.Elapsed.TotalSeconds, 2);
            available=[bool]$status; components=@($processes) } | ConvertTo-Json -Depth 4 -Compress))
        $writer.Flush()
        $samples++
        $remaining = $DurationMinutes * 60 - $clock.Elapsed.TotalSeconds
        if ($remaining -gt 0) { Start-Sleep -Milliseconds ([int](1000 * [math]::Min($IntervalSeconds, $remaining))) }
    } while ($remaining -gt 0)
    @{ file=$path; samples=$samples; unavailableSamples=$unavailable;
        elapsedSeconds=[math]::Round($clock.Elapsed.TotalSeconds, 2) } | ConvertTo-Json
} finally { $writer.Dispose() }
