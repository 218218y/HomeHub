function Open-HomeHubWebAccess([string]$Workspace) {
    $lockFile = Join-Path ([IO.Path]::GetFullPath($Workspace)) '.homehub-web.lock'
    if ($homeHubWebAccess -is [IO.FileStream] -and $homeHubWebAccess.CanWrite -and $homeHubWebAccess.Name -eq $lockFile) {
        return
    }
    $entry = Get-Item -LiteralPath $lockFile -Force -ErrorAction SilentlyContinue
    if ($entry -and ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
        throw 'The HomeHub workspace dependency lock must be a regular file.'
    }
    try {
        [IO.File]::Open($lockFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    } catch [IO.IOException] {
        if (($_.Exception.GetBaseException().HResult -band 0xffff) -notin 32,33) { throw }
        throw 'HomeHub DEV or a build/test already owns the workspace web dependencies. Stop it before retrying.'
    }
}
