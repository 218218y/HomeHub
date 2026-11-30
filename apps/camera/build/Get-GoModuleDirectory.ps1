function Get-GoModuleDirectory {
    param(
        [Parameter(Mandatory)][string]$WorkingDirectory,
        [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._/-]*$')][string]$Module
    )

    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = (Get-Command go.exe -CommandType Application -TotalCount 1 -ErrorAction Stop).Source
    $info.WorkingDirectory = (Resolve-Path -LiteralPath $WorkingDirectory -ErrorAction Stop).Path
    $info.Arguments = 'list -mod=readonly -m -f "{{.Dir}}" ' + $Module
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    # Go writes UTF-8 when stdout is redirected, independent of the console code page.
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $process = [Diagnostics.Process]::Start($info)
    try {
        $output = $process.StandardOutput.ReadToEndAsync()
        $errors = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) { throw "Could not locate Go module $Module. $($errors.Result.Trim())" }
        $directory = $output.Result.TrimEnd("`r", "`n")
        if (!$directory -or !(Test-Path -LiteralPath $directory -PathType Container)) {
            throw "Go module $Module has no local directory."
        }
        $directory
    } finally { $process.Dispose() }
}
