function Open-HomeHubWebAccess([string]$Workspace) {
    $lockFile = Join-Path ([IO.Path]::GetFullPath($Workspace)) '.homehub-web.lock'
    # Child build scripts inherit the current lease through PowerShell's call scope.
    # Return a borrowed lease so their own assignment preserves the handle for grandchildren.
    $stream = $homeHubWebAccess.Stream
    $ownsStream = $stream -isnot [IO.FileStream] -or !$stream.CanWrite -or $stream.Name -ne $lockFile
    if ($ownsStream) {
        $entry = Get-Item -LiteralPath $lockFile -Force -ErrorAction SilentlyContinue
        if ($entry -and ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
            throw 'The HomeHub workspace dependency lock must be a regular file.'
        }
        try {
            $stream = [IO.File]::Open($lockFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        } catch [IO.IOException] {
            if (($_.Exception.GetBaseException().HResult -band 0xffff) -notin 32,33) { throw }
            throw 'HomeHub DEV or a build/test already owns the workspace web dependencies. Stop it before retrying.'
        }
    }
    $lease = [pscustomobject]@{ Stream = $stream; OwnsStream = $ownsStream }
    Add-Member -InputObject $lease -MemberType ScriptMethod -Name Dispose -Value {
        if ($this.OwnsStream) { $this.Stream.Dispose() }
    }
    return $lease
}
