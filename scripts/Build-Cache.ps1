# Only callers holding the workspace web lease may access the shared Cargo cache.
# Never place package publication or source evidence in this directory.
function Get-HomeHubDreameCargoCache([string]$Workspace, [string]$ToolchainIdentity) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $key = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes("dreame-cargo-v1`n$ToolchainIdentity"))).Replace('-', '').ToLowerInvariant().Substring(0, 24)
    } finally { $sha.Dispose() }
    $path = [IO.Path]::GetFullPath($Workspace)
    foreach ($part in 'artifacts','build-cache','dreame',$key,'cargo-target') {
        $path = Join-Path $path $part
        $entry = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        if (!$entry) { $entry = New-Item -ItemType Directory -Path $path }
        if (!$entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Refusing linked or invalid Cargo cache directory: $path"
        }
    }
    return $path
}
